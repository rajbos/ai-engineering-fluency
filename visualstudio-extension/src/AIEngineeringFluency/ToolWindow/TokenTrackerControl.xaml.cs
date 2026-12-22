using System;
using System.Collections.Generic;
using System.IO;
using System.Reflection;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using AIEngineeringFluency.Data;
using AIEngineeringFluency.WebBridge;
using Microsoft.VisualStudio.Shell;
using Microsoft.VisualStudio.Shell.Interop;
using Microsoft.Web.WebView2.Core;

namespace AIEngineeringFluency.ToolWindow
{
    public partial class TokenTrackerControl : UserControl
    {
        private bool   _webViewReady;
        private string _currentView = "details";

        /// <summary>
        /// Last rendered HTML per view name.  Populated by <see cref="RefreshAsync"/>;
        /// served instantly on navigation so the user never waits for a redundant CLI call.
        /// </summary>
        private readonly Dictionary<string, string> _viewHtmlCache = new Dictionary<string, string>();

        /// <summary>
        /// Payload scripts for views whose page was too large to carry its data inline (see
        /// <see cref="BuildViewHtml"/>), keyed like <see cref="_viewHtmlCache"/>.
        /// </summary>
        private readonly Dictionary<string, string> _viewPayloadScripts = new Dictionary<string, string>();

        // The Work view's filters as the page last reported them (sanitized JSON), put back on its next load.
        private string? _workItemsViewState;

        /// <summary>Id of the payload script currently registered with WebView2, if any.</summary>
        private string? _payloadScriptId;

        /// <summary>Counts page loads, so one that a newer load overtook can tell and step aside.</summary>
        private int _htmlNavigationRequest;

        /// <summary>
        /// Counts view changes. Every load that waits on the CLI takes a token before the fetch
        /// and shows its result only while that token is still current, so data that arrives
        /// after the user moved on never pulls them back.
        /// </summary>
        private readonly Utilities.ViewGeneration _viewGeneration = new Utilities.ViewGeneration();

        public TokenTrackerControl()
        {
            InitializeComponent();
            Loaded += OnLoaded;
        }

        // ── Initialisation ──────────────────────────────────────────────────────

        private void OnLoaded(object sender, RoutedEventArgs e)
        {
            Loaded -= OnLoaded;
            // Use JoinableTaskFactory.RunAsync (VS threading best practice, avoids VSTHRD100/VSTHRD001)
            _ = ThreadHelper.JoinableTaskFactory.RunAsync(async () =>
            {
                try   { await InitWebViewAsync(); }
                catch (Exception ex) { FallbackText.Text = $"WebView2 initialisation failed:\n{ex.Message}"; }
            });
        }

        private async Task InitWebViewAsync()
        {
            try
            {
                // Use a writable user-data folder so WebView2 works inside the
                // VS experimental instance (the default location is often denied).
                var userDataFolder = Path.Combine(
                    Path.GetTempPath(),
                    "AIEngineeringFluency-WebView2");
                var env = await CoreWebView2Environment.CreateAsync(
                    userDataFolder: userDataFolder);

                await WebView.EnsureCoreWebView2Async(env);

                // Disable unnecessary browser chrome
                WebView.CoreWebView2.Settings.IsStatusBarEnabled          = false;
                WebView.CoreWebView2.Settings.AreDefaultContextMenusEnabled = false;
                WebView.CoreWebView2.Settings.AreDevToolsEnabled           = true; // useful while developing

                // Map virtual host → folder containing the bundled .js files
                var webviewDir = Path.Combine(
                    Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location)!,
                    "webview");

                if (Directory.Exists(webviewDir))
                {
                    WebView.CoreWebView2.SetVirtualHostNameToFolderMapping(
                        "copilot-tracker.local",
                        webviewDir,
                        CoreWebView2HostResourceAccessKind.Allow);
                }

                // Handle navigation commands posted by JS (e.g. tab switches)
                WebView.CoreWebView2.WebMessageReceived += OnWebMessageReceived;

                // Open external http(s) links (e.g. the "create an issue" repo link and
                // social-share targets) in the user's system browser instead of inside the
                // tool window. Covers both target=_blank/window.open (NewWindowRequested) and
                // plain top-level anchor navigations (NavigationStarting).
                WebView.CoreWebView2.NewWindowRequested   += OnNewWindowRequested;
                WebView.CoreWebView2.NavigationStarting   += OnNavigationStarting;

                _webViewReady = true;

                // The WebView stays hidden until it has a page (RefreshAsync shows it): a WPF
                // text cannot be drawn over it, and the first CLI run can take minutes.
                FallbackText.Text = CliBridge.FirstLoadMessage;

                // Run the CLI in the open solution's folder so workspace-scoped scans (tool
                // curation's MCP config and skills) look at this solution, not devenv's cwd.
                await SyncSolutionDirectoryAsync();

                // Warm all CLI caches in one shot via `all --json` before loading any view.
                // Individual view calls that follow will return from in-memory cache.
                await CliBridge.GetAllDataAsync();

                // Show the details view as soon as usage stats are available (may use the
                // in-memory cache from the toolbar timer that fires 3 s after extension load).
                _currentView = "details";
                await RefreshAsync();

                // Kick off sequential background preloading of all other views so they
                // are cached and spinner-free by the time the user navigates to them.
                _ = ThreadHelper.JoinableTaskFactory.RunAsync(() => BackgroundPreloadOtherViewsAsync());
            }
            catch (Exception ex)
            {
                FallbackText.Text = $"WebView2 initialisation failed:\n{ex.Message}\n\n"
                                  + "Make sure the WebView2 Runtime is installed.";
            }
        }

        /// <summary>
        /// Folder of the open solution (or of the folder opened with Open Folder), or
        /// <c>null</c> when nothing is open or the solution service is unavailable.
        /// </summary>
        private static async Task<string?> GetSolutionDirectoryAsync()
        {
            try
            {
                await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
                if (Package.GetGlobalService(typeof(SVsSolution)) is IVsSolution solution
                    && solution.GetSolutionInfo(out var directory, out _, out _) == 0)
                {
                    return string.IsNullOrWhiteSpace(directory) ? null : directory;
                }
            }
            catch (Exception ex)
            {
                Utilities.OutputLogger.LogWarning($"Could not resolve the solution directory: {ex.Message}");
            }
            return null;
        }

        /// <summary>
        /// Points the CLI at the currently open solution. When that is a different folder than
        /// last time, the cached Usage page is dropped with it: its tool curation describes the
        /// previous solution.
        /// </summary>
        private async Task SyncSolutionDirectoryAsync()
        {
            var directory  = await GetSolutionDirectoryAsync();
            var generation = CliBridge.WorkingDirectoryGeneration;
            CliBridge.WorkingDirectory = directory;
            if (CliBridge.WorkingDirectoryGeneration != generation) { _viewHtmlCache.Remove("usage"); }
        }

        /// <summary>
        /// Caches a rendered page. The Usage page is skipped when the solution changed while
        /// its data was being fetched (<paramref name="generation"/> was captured before the
        /// fetch), so an older load or background preload cannot restore a stale page.
        /// </summary>
        private void CacheViewHtml(string view, string html, int generation)
        {
            if (view == "usage" && generation != CliBridge.WorkingDirectoryGeneration) { return; }
            _viewHtmlCache[view] = html;
        }

        // ── Public API ─────────────────────────────────────────────────────────

        public async Task RefreshAsync()
        {
            if (!_webViewReady) { return; }

            // The user may have opened another solution since the last load.
            await SyncSolutionDirectoryAsync();

            Utilities.OutputLogger.Log($"Loading view: {_currentView}");

            // Show a text overlay while data is loading.  We deliberately avoid
            // calling NavigateToString here so we don't trigger a navigation that
            // immediately gets cancelled, which leaves WebView2 in a black state.
            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
            FallbackText.Text       = WebView.Visibility == Visibility.Visible ? "Loading…" : CliBridge.FirstLoadMessage;
            FallbackText.Visibility = Visibility.Visible;

            // Taken together and before the fetch, which can take minutes: the view this load is
            // for, and the token that tells afterwards whether the user has navigated since.
            var view           = _currentView;
            var viewGeneration = _viewGeneration.Current;

            try
            {
                var generation = CliBridge.WorkingDirectoryGeneration;
                var statsJson  = await FetchStatsJsonAsync(view);
                var html       = BuildViewHtml(view, statsJson);

                // Store in cache so subsequent navigations to this view are instant
                CacheViewHtml(view, html, generation);

                await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
                if (!_viewGeneration.IsCurrent(viewGeneration))
                {
                    // The user opened another view while this one loaded. The fresh page stays
                    // cached for their next visit; the view they are on now is left alone.
                    Utilities.OutputLogger.Log($"View '{view}' loaded after the user moved on; cached, not shown");
                    return;
                }

                await NavigateToHtmlAsync(view, html);
                WebView.Visibility      = Visibility.Visible;
                FallbackText.Visibility = Visibility.Collapsed;
                Utilities.OutputLogger.Log($"View loaded: {view}");
            }
            catch (Exception ex)
            {
                Utilities.OutputLogger.LogError($"RefreshAsync: failed to load view '{view}'", ex);
                await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
                // An error for a view the user has left must not cover the one they are on.
                if (!_viewGeneration.IsCurrent(viewGeneration)) { return; }
                FallbackText.Text = $"Error loading token data:\n{ex.Message}";
            }
        }

        /// <summary>
        /// Resets the current view back to the default (details) and refreshes.
        /// Use this when a view is stuck or rendering incorrectly.
        /// </summary>
        public async Task ResetViewAsync()
        {
            Utilities.OutputLogger.Log($"Resetting view (was: {_currentView}) → details");
            _viewHtmlCache.Clear(); // discard all cached HTML so next navigation fetches fresh data
            _viewPayloadScripts.Clear();
            _viewGeneration.Advance();
            _currentView = "details";
            await RefreshAsync();

            // Restart background preloading so all tabs are warm after the reset
            _ = ThreadHelper.JoinableTaskFactory.RunAsync(() => BackgroundPreloadOtherViewsAsync());
        }

        // ── Data fetching ──────────────────────────────────────────────────────

        /// <summary>
        /// Runs after the initial details view is shown. Loads the remaining views one by one
        /// in the background so they are cached and spinner-free when the user navigates to them.
        /// The CLI's on-disk session cache is already warm from the initial <c>usage --json</c>
        /// call, so each subsequent command completes much faster than the first run.
        /// </summary>
        private async Task BackgroundPreloadOtherViewsAsync()
        {
            // Order matches most-likely navigation order: usage → chart → maturity → environmental
            var views = new[] { "usage", "chart", "maturity", "environmental" };
            foreach (var view in views)
            {
                if (_viewHtmlCache.ContainsKey(view)) { continue; }
                try
                {
                    Utilities.OutputLogger.Log($"Background preloading view: {view}");
                    var generation = CliBridge.WorkingDirectoryGeneration;
                    var statsJson  = await FetchStatsJsonAsync(view);
                    CacheViewHtml(view, ThemedHtmlBuilder.Build(view, statsJson), generation);
                    Utilities.OutputLogger.Log($"Background preloaded view: {view}");
                }
                catch (Exception ex)
                {
                    Utilities.OutputLogger.LogWarning($"BackgroundPreload: failed to preload view '{view}': {ex.Message}");
                }
            }
            Utilities.OutputLogger.Log("Background preloading complete — all views cached");
        }

        private static async Task<string> FetchStatsJsonAsync(string view)
        {
            var serOpts = new JsonSerializerOptions { PropertyNamingPolicy = JsonNamingPolicy.CamelCase };

            switch (view)
            {
                case "chart":
                {
                    var raw = await CliBridge.GetChartDataJsonAsync();
                    if (!string.IsNullOrWhiteSpace(raw)) { return InjectCompactNumbers(raw!); }
                    // Fallback: empty chart payload
                    return JsonSerializer.Serialize(new
                    {
                        labels = Array.Empty<string>(),
                        tokensData = Array.Empty<int>(),
                        sessionsData = Array.Empty<int>(),
                        modelDatasets = Array.Empty<object>(),
                        editorDatasets = Array.Empty<object>(),
                        editorTotalsMap = new { },
                        repositoryDatasets = Array.Empty<object>(),
                        repositoryTotalsMap = new { },
                        dailyCount = 0,
                        totalTokens = 0,
                        avgTokensPerDay = 0,
                        totalSessions = 0,
                        lastUpdated = DateTime.UtcNow.ToString("o"),
                        backendConfigured = false,
                    }, serOpts);
                }
                case "usage":
                {
                    var raw = await CliBridge.GetUsageAnalysisJsonAsync();
                    if (!string.IsNullOrWhiteSpace(raw)) { return raw!; }
                    // Fallback: empty usage payload
                    return JsonSerializer.Serialize(new
                    {
                        today = new { },
                        last30Days = new { },
                        month = new { },
                        lastMonth = new { },
                        locale = "en-US",
                        lastUpdated = DateTime.UtcNow.ToString("o"),
                        backendConfigured = false,
                    }, serOpts);
                }
                case "environmental":
                {
                    var envStats = await StatsBuilder.BuildEnvironmentalAsync();
                    envStats.CompactNumbers = Options.ExtensionSettings.CompactNumbers;
                    return JsonSerializer.Serialize(envStats, serOpts);
                }
                case "maturity":
                {
                    var maturity = await StatsBuilder.BuildMaturityAsync();
                    return JsonSerializer.Serialize(maturity, serOpts);
                }
                case "fluency-level-viewer":
                {
                    return BuildFluencyLevelJson();
                }
                case "diagnostics":
                {
                    // The shared Diagnostics payload, built by the CLI. "null" makes the
                    // view render its own "no data" state instead of throwing.
                    var raw = await CliBridge.GetDiagnosticsJsonAsync();
                    return string.IsNullOrWhiteSpace(raw) ? "null" : raw!;
                }
                case "efficiency":
                {
                    var raw = await CliBridge.GetEfficiencyJsonAsync();
                    if (!string.IsNullOrWhiteSpace(raw)) { return InjectCompactNumbers(raw!); }
                    // No empty-payload fallback here: the view dereferences nested fields that only
                    // the shared builder (behind the CLI) knows how to zero. Failing keeps the
                    // previous view on screen instead of a page with no navigation.
                    throw new InvalidOperationException("Efficiency data is unavailable (the CLI returned no data).");
                }
                case "work-items":
                {
                    // Never waits for the CLI: without fresh data the view opens in its
                    // "scanning" state (over the previous result, if any) and
                    // PostWorkItemsDataAsync delivers the new one.
                    var lastWorkItems = CliBridge.GetLastWorkItemsJson(out var workItemsFresh);
                    return CliBridge.BuildWorkItemsInitialJson(lastWorkItems, scanning: !workItemsFresh);
                }
                default:
                {
                    // BuildAsync runs (or reuses) the CLI call; the webview gets the CLI's
                    // own JSON, not the typed model, so no field is dropped on the way.
                    var stats = await StatsBuilder.BuildAsync();
                    return StatsBuilder.BuildDetailsJson(
                        stats != null ? CliBridge.GetCachedDetailsJson() : null,
                        Options.ExtensionSettings.CompactNumbers);
                }
            }
        }

        /// <summary>
        /// Builds the Scoring Guide payload from the <c>fluencyLevelData.json</c> rubric
        /// staged next to the assembly. The rubric is static reference data — the same file
        /// the fluency scores are calculated against — so it needs no CLI round trip; only
        /// the <c>backendConfigured</c> flag (which gates the Team Dashboard nav button)
        /// comes from the cached stats.
        /// </summary>
        /// <returns>
        /// The view's initial JSON, or the literal <c>null</c> when the rubric file is
        /// missing or malformed — the webview renders "No data available." for that rather
        /// than throwing on an empty category list.
        /// </returns>
        private static string BuildFluencyLevelJson()
        {
            try
            {
                var rubricPath = Path.Combine(
                    Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location)!,
                    "webview",
                    "fluencyLevelData.json");

                if (!File.Exists(rubricPath))
                {
                    Utilities.OutputLogger.LogWarning($"Scoring Guide: rubric not found at {rubricPath}");
                    return "null";
                }

                if (JsonNode.Parse(File.ReadAllText(rubricPath)) is not JsonArray categories)
                {
                    Utilities.OutputLogger.LogWarning("Scoring Guide: rubric is not a JSON array");
                    return "null";
                }

                return new JsonObject
                {
                    ["categories"]        = categories,
                    ["isDebugMode"]       = false,
                    ["backendConfigured"] = CliBridge.GetCachedStats()?.BackendConfigured ?? false,
                }.ToJsonString();
            }
            catch (Exception ex)
            {
                Utilities.OutputLogger.LogError($"Scoring Guide: failed to build payload: {ex.Message}");
                return "null";
            }
        }

        // ── Loading overlay & navigation ──────────────────────────────────────

        /// <summary>
        /// Adds (or overrides) the top-level <c>compactNumbers</c> flag on a raw JSON object
        /// string emitted by the CLI, so settings honour the user's preference for views whose
        /// payload is passed through verbatim (e.g. chart). Falls back to the original string
        /// when the JSON cannot be parsed.
        /// </summary>
        private static string InjectCompactNumbers(string rawJson)
        {
            try
            {
                if (JsonNode.Parse(rawJson) is JsonObject obj)
                {
                    obj["compactNumbers"] = Options.ExtensionSettings.CompactNumbers;
                    return obj.ToJsonString();
                }
            }
            catch (JsonException)
            {
                // Malformed JSON — return as-is so the webview still renders something.
            }
            return rawJson;
        }


        /// <summary>
        /// Injects a full-page spinner overlay into the currently visible WebView page.
        /// The overlay disappears naturally when NavigateToString replaces the page.
        /// </summary>
        private async Task ShowLoadingOverlayAsync()
        {
            if (!_webViewReady) { return; }
            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
            await WebView.CoreWebView2.ExecuteScriptAsync(
                "(function(){" +
                "  if(document.getElementById('__vs-loading-overlay__')){return;}" +
                "  var s=document.createElement('style');" +
                "  s.textContent='@keyframes __vs-spin__{to{transform:rotate(360deg)}}';" +
                "  document.head.appendChild(s);" +
                "  var o=document.createElement('div');" +
                "  o.id='__vs-loading-overlay__';" +
                "  o.style.cssText='position:fixed;inset:0;background:rgba(20,20,20,0.82);display:flex;flex-direction:column;align-items:center;justify-content:center;z-index:99999;pointer-events:none;';" +
                "  o.innerHTML='<div style=\"width:28px;height:28px;border:3px solid #555;border-top-color:#ccc;border-radius:50%;animation:__vs-spin__ 0.7s linear infinite;\"></div>" +
                "<div style=\"margin-top:10px;font-size:13px;color:#bbb;font-family:sans-serif;\">Loading\u2026</div>';" +
                "  document.body.appendChild(o);" +
                "})();");
        }

        /// <summary>
        /// Runs (or joins) the Work view's CLI scan and posts the result to the page, which shows
        /// its own "scanning" state meanwhile. The scan can take minutes on a long history, so the
        /// view-generation token is taken before it starts and a result that arrives after the
        /// user has navigated is dropped, including when they are back on the Work view (that
        /// page asks again with its own <c>ready</c> and joins the same scan). The result stays
        /// in the CLI bridge's cache either way.
        /// </summary>
        private async Task PostWorkItemsDataAsync()
        {
            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
            var generation = _viewGeneration.Current;

            string? raw = null;
            try
            {
                raw = await CliBridge.GetWorkItemsJsonAsync();
            }
            catch (Exception ex)
            {
                // Starting the bundled exe can throw (blocked or missing); the page shows its error state.
                Utilities.OutputLogger.LogError("Work view: fetching data failed", ex);
            }
            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();

            // The cached page was built before the scan finished; rebuild it on the next visit.
            _viewHtmlCache.Remove("work-items");
            _viewPayloadScripts.Remove("work-items");
            if (!_webViewReady || !_viewGeneration.IsCurrent(generation) || _currentView != "work-items")
            {
                Utilities.OutputLogger.Log("Work view: data arrived after the user moved on; not posted");
                return;
            }
            WebView.CoreWebView2.PostWebMessageAsJson(CliBridge.BuildWorkItemsDataMessage(raw));
        }

        /// <summary>Shows loading overlay, changes the current view, then refreshes.</summary>
        private async Task NavigateToViewAsync(string view)
        {
            _viewGeneration.Advance();
            _currentView = view;

            // A solution opened since the Usage page was rendered makes that page stale.
            if (view == "usage") { await SyncSolutionDirectoryAsync(); }

            // If we have cached HTML for this view, render it instantly without hitting the CLI
            if (_viewHtmlCache.TryGetValue(view, out var cachedHtml))
            {
                Utilities.OutputLogger.Log($"Serving cached HTML for view: {view}");
                await NavigateToHtmlAsync(view, cachedHtml);
                return;
            }

            // First visit — show spinner and fetch fresh data
            await ShowLoadingOverlayAsync();
            await RefreshAsync();
        }

        /// <summary>
        /// Builds a view's page. A payload that would push the page past what
        /// <c>NavigateToString</c> accepts (the Efficiency view on a long history) is kept out of
        /// the HTML and remembered for <see cref="NavigateToHtmlAsync"/> to inject instead.
        /// </summary>
        private string BuildViewHtml(string view, string statsJson)
        {
            var html = ThemedHtmlBuilder.Build(view, statsJson);
            if (!ThemedHtmlBuilder.ExceedsInlineLimit(html))
            {
                _viewPayloadScripts.Remove(view);
                return html;
            }

            Utilities.OutputLogger.Log($"View '{view}': payload too large to inline; injecting it separately");
            _viewPayloadScripts[view] = ThemedHtmlBuilder.BuildPayloadScript(view, statsJson);
            return ThemedHtmlBuilder.Build(view, statsJson, inlinePayload: false);
        }

        /// <summary>
        /// Loads <paramref name="html"/> for <paramref name="view"/>. When the view's payload is
        /// not inline it is registered to run at document creation, before any script in the page,
        /// and the previous view's registration is dropped so its data never reaches another page.
        /// </summary>
        private async Task NavigateToHtmlAsync(string view, string html)
        {
            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
            var request = ++_htmlNavigationRequest;
            if (_payloadScriptId != null)
            {
                WebView.CoreWebView2.RemoveScriptToExecuteOnDocumentCreated(_payloadScriptId);
                _payloadScriptId = null;
            }
            if (_viewPayloadScripts.TryGetValue(view, out var payloadScript))
            {
                // Registering is asynchronous, so another load can start (and finish) meanwhile.
                // That newer load wins: this one withdraws its script, which the newer load could
                // not have removed because its id was not known yet, and leaves the page alone.
                var scriptId = await WebView.CoreWebView2.AddScriptToExecuteOnDocumentCreatedAsync(payloadScript);
                if (request != _htmlNavigationRequest)
                {
                    WebView.CoreWebView2.RemoveScriptToExecuteOnDocumentCreated(scriptId);
                    return;
                }
                _payloadScriptId = scriptId;
            }
            if (view == "work-items") { html = ThemedHtmlBuilder.ApplyViewState(html, _workItemsViewState); }
            WebView.CoreWebView2.NavigateToString(html);
        }

        /// <summary>
        /// Opens the Efficiency view. Its data comes from a separate, slower CLI command than the
        /// other views (about three months of analyzed sessions), so it is fetched on first use
        /// rather than preloaded, and when it cannot be fetched the current view stays on screen.
        /// </summary>
        private async Task ShowEfficiencyAsync()
        {
            if (!_viewHtmlCache.ContainsKey("efficiency"))
            {
                var generation = _viewGeneration.Current;
                await ShowLoadingOverlayAsync();
                string? json = null;
                try
                {
                    json = await CliBridge.GetEfficiencyJsonAsync();
                }
                catch (Exception ex)
                {
                    // Starting the bundled exe can throw (blocked or missing); treated as no data.
                    Utilities.OutputLogger.LogError("Efficiency view: fetching data failed", ex);
                }
                await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
                if (!_viewGeneration.IsCurrent(generation))
                {
                    // The fetch can take minutes; the user has since opened another view.
                    Utilities.OutputLogger.Log("Efficiency view: data arrived after the user moved on; not switching views");
                    return;
                }
                if (json == null)
                {
                    Utilities.OutputLogger.LogWarning("Efficiency view: no data from the CLI; staying on the current view");
                    await NavigateToViewAsync(_currentView == "efficiency" ? "details" : _currentView);
                    return;
                }
            }
            await NavigateToViewAsync("efficiency");
        }

        // ── Incoming messages from JS ──────────────────────────────────────────

        /// <summary>Virtual host the bundled webview assets are served from.</summary>
        private const string VirtualHost = "copilot-tracker.local";

        /// <summary>
        /// Opens target=_blank / window.open links in the system browser rather than a popup.
        /// </summary>
        private void OnNewWindowRequested(object? sender, CoreWebView2NewWindowRequestedEventArgs e)
        {
            e.Handled = true;
            OpenInBrowser(e.Uri);
        }

        /// <summary>
        /// Intercepts top-level anchor navigations to external pages and opens them in the
        /// system browser, keeping the tool window on the dashboard. Navigations to the bundled
        /// virtual host (and non-http schemes used by NavigateToString) are allowed through.
        /// </summary>
        private void OnNavigationStarting(object? sender, CoreWebView2NavigationStartingEventArgs e)
        {
            var uri = e.Uri ?? string.Empty;
            if (!uri.StartsWith("http://", StringComparison.OrdinalIgnoreCase) &&
                !uri.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
            {
                // about: and data: are how NavigateToString loads our own HTML. Any other
                // scheme (file:, OS protocol handlers such as ms-msdt:) is refused (WV-04).
                if (!uri.StartsWith("about:", StringComparison.OrdinalIgnoreCase) &&
                    !uri.StartsWith("data:", StringComparison.OrdinalIgnoreCase))
                {
                    e.Cancel = true;
                    Utilities.OutputLogger.LogWarning("Blocked a webview navigation with a disallowed scheme.");
                }
                return;
            }
            if (uri.IndexOf(VirtualHost, StringComparison.OrdinalIgnoreCase) >= 0)
            {
                return; // our own bundle assets
            }
            e.Cancel = true;
            OpenInBrowser(uri);
        }

        /// <summary>
        /// Methodology links the environmental view may ask to open, by id. Mirrors
        /// <c>ENVIRONMENTAL_METHODOLOGY_SOURCES</c> in <c>src/environmentalImpact.ts</c>;
        /// <c>environmentalImpact.test.ts</c> fails if the two drift apart.
        /// </summary>
        private static readonly System.Collections.Generic.IReadOnlyDictionary<string, string> EnvironmentalMethodologySources =
            new System.Collections.Generic.Dictionary<string, string>
            {
                ["paper"] = "https://arxiv.org/abs/2505.09598",
                ["neuland"] = "https://github.com/neuland/tokendashboard-backend/blob/main/docs/co2-methodology.md",
            };

        /// <summary>Launches <paramref name="url"/> in the default system browser.</summary>
        private static void OpenInBrowser(string url)
        {
            if (!Utilities.ExternalLinkPolicy.IsAllowed(url))
            {
                // WV-04: never hand file:, command:, javascript: or OS protocol-handler
                // URLs from the webview to the shell.
                if (!string.IsNullOrWhiteSpace(url))
                {
                    Utilities.OutputLogger.LogWarning("Refused to open a webview link with a disallowed scheme.");
                }
                return;
            }
            try
            {
                System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(url)
                {
                    UseShellExecute = true,
                });
                Utilities.OutputLogger.Log($"Opened external link: {url}");
            }
            catch (Exception ex)
            {
                Utilities.OutputLogger.LogWarning($"Failed to open external link '{url}': {ex.Message}");
            }
        }

        private void OnWebMessageReceived(object? sender, CoreWebView2WebMessageReceivedEventArgs e)
        {
            try
            {
                using var doc  = JsonDocument.Parse(e.WebMessageAsJson);
                var root = doc.RootElement;

                if (!root.TryGetProperty("command", out var cmdProp)) { return; }

                _ = ThreadHelper.JoinableTaskFactory.RunAsync(async () =>
                {
                    var cmd = cmdProp.GetString();
                    Utilities.OutputLogger.Log($"WebMessage received: {cmd} (current view: {_currentView})");

                    switch (cmd)
                    {
                        case "refresh":
                            // The Work view shows its own "scanning" state and takes new data as a
                            // message, so it is refreshed in place: reloading the document would
                            // collapse its expanded rows.
                            if (_currentView == "work-items") { await PostWorkItemsDataAsync(); }
                            else { await RefreshAsync(); }
                            break;

                        case "vsViewState":
                            // The Work view's filters, kept for its next page load.
                            if (_currentView == "work-items" && root.TryGetProperty("state", out var viewState))
                            {
                                _workItemsViewState = ThemedHtmlBuilder.SanitizeViewState(viewState) ?? _workItemsViewState;
                            }
                            break;

                        case "showDetails":
                            await NavigateToViewAsync("details");
                            break;

                        case "showChart":
                            await NavigateToViewAsync("chart");
                            break;

                        case "showUsageAnalysis":
                            await NavigateToViewAsync("usage");
                            break;

                        case "showDiagnostics":
                            await NavigateToViewAsync("diagnostics");
                            break;

                        case "copyReport":
                            await CopyDiagnosticReportAsync();
                            break;

                        case "openIssue":
                            // Fixed address: the page never supplies the URL.
                            OpenInBrowser(NewIssueUrl);
                            break;

                        case "openSessionFile":
                        case "revealPath":
                        {
                            var pathKey = cmd == "openSessionFile" ? "file" : "path";
                            var requested = root.TryGetProperty(pathKey, out var pathProp) && pathProp.ValueKind == JsonValueKind.String
                                ? pathProp.GetString()
                                : null;
                            RevealInExplorer(requested);
                            break;
                        }

                        case "showEnvironmental":
                            await NavigateToViewAsync("environmental");
                            break;

                        case "showMaturity":
                            await NavigateToViewAsync("maturity");
                            break;

                        case "showFluencyLevelViewer":
                            await NavigateToViewAsync("fluency-level-viewer");
                            break;

                        case "showEfficiency":
                            await ShowEfficiencyAsync();
                            break;

                        case "shareToSocial":
                        {
                            var platform = root.TryGetProperty("platform", out var platformProp) && platformProp.ValueKind == JsonValueKind.String ? platformProp.GetString() : null;
                            var dataUrl  = root.TryGetProperty("dataUrl",  out var dataUrlProp)  && dataUrlProp.ValueKind  == JsonValueKind.String ? dataUrlProp.GetString()  : null;
                            await ShareFluencyCardAsync(platform, dataUrl);
                            break;
                        }

                        case "shareToSocialFailed":
                            Utilities.OutputLogger.LogWarning("Fluency share: the webview could not render the share card image");
                            break;

                        case "copyText":
                        {
                            var text = root.TryGetProperty("text", out var textProp) && textProp.ValueKind == JsonValueKind.String ? textProp.GetString() : null;
                            await CopyTextToClipboardAsync(text);
                            break;
                        }

                        case "showWorkItems":
                            await NavigateToViewAsync("work-items");
                            break;

                        case "extensionPointAction":
                        {
                            // The only extension-point button this host registers is the Work
                            // view's navigation entry (ThemedHtmlBuilder.BuildVsNavScript).
                            var buttonId = root.TryGetProperty("buttonId", out var buttonIdProp) && buttonIdProp.ValueKind == JsonValueKind.String
                                ? buttonIdProp.GetString()
                                : null;
                            if (buttonId == ThemedHtmlBuilder.WorkItemsButtonId)
                            {
                                await NavigateToViewAsync("work-items");
                            }
                            break;
                        }

                        case "showDashboard":
                            // Dashboard view not yet implemented — fall back to details
                            await NavigateToViewAsync("details");
                            break;

                        case "jsError":
                        {
                            var jsMsg = root.TryGetProperty("message", out var jsMsgProp) ? jsMsgProp.GetString() : "(no message)";
                            var jsSrc = root.TryGetProperty("source",  out var jsSrcProp)  ? jsSrcProp.GetString()  : "";
                            var jsLine = root.TryGetProperty("line",   out var jsLineProp) ? jsLineProp.GetInt32()  : 0;
                            Utilities.OutputLogger.LogError($"WebView JS error in view '{_currentView}': {jsMsg} at {jsSrc}:{jsLine}");
                            break;
                        }

                        case "openMethodologySource":
                        {
                            // Fixed id -> URL lookup: the webview never supplies the address itself.
                            var source = root.TryGetProperty("source", out var sourceProp) ? sourceProp.GetString() : null;
                            if (source != null && EnvironmentalMethodologySources.TryGetValue(source, out var sourceUrl))
                            {
                                OpenInBrowser(sourceUrl);
                            }
                            break;
                        }

                        case "ready":
                            // The Work view asking for its data once it has rendered.
                            if (_currentView == "work-items") { await PostWorkItemsDataAsync(); }
                            break;

                        // Diagnostic/handshake-only messages posted by the shared VS Code webview bundles.
                        // The VS Code host consumes these (readiness signalling); the Visual Studio host
                        // has no equivalent surface, so they are intentionally no-ops here rather than
                        // falling through to the "unknown command" warning below.
                        case "usageWebviewReady":
                        case "usageWebviewTrace":
                        // Usage view notices with no visible control behind them here: the "insight
                        // seen" marker posted on opening the Insights tab, the session-column
                        // preference (applies for the life of the page; not persisted) and
                        // tool-curation tracing.
                        case "insightAction":
                        case "saveSessionColumnSettings":
                        case "traceUsageCuration":
                            break;

                        // Recent Sessions asks for a period the payload did not carry. The periods
                        // the CLI cannot supply are removed from the dropdown (ThemedHtmlBuilder),
                        // so this is unexpected: log it instead of answering.
                        case "loadRecentSessions":
                        {
                            var period = root.TryGetProperty("period", out var periodProp) && periodProp.ValueKind == JsonValueKind.String ? periodProp.GetString() : "(none)";
                            Utilities.OutputLogger.LogWarning($"Recent Sessions: period '{period}' is not in the CLI payload; not loaded");
                            break;
                        }

                        // Diagnostics view: handshakes and notices for VS Code features this host
                        // does not have (What's New reveals, the stats-loading banner).
                        case "viewTabOpened":
                        case "surfaceNavReady":
                        case "surfaceRevealHandled":
                        case "queryStatsLoading":
                            break;

                        // Diagnostics view: posted only by controls ThemedHtmlBuilder hides in
                        // Visual Studio (BuildVsHideCss) because they need VS Code settings, VS Code
                        // global state, GitHub sign-in or data the CLI's diagnostics payload lacks.
                        // Listed so a control that becomes visible again is a known no-op, not an
                        // "unknown command" warning.
                        case "openFormattedJsonlFile":
                        case "reportNewEditorPath":
                        case "clearCache":
                        case "pickFolder":
                        case "analyzeFolder":
                        case "analyzeModelUsage":
                        case "configureBackend":
                        case "configureTeamServer":
                        case "authenticateGitHub":
                        case "signOutGitHub":
                        case "openDisplaySettings":
                        case "updateDisplaySetting":
                        case "resetInsightsState":
                        case "resetDiscoveredEditors":
                        case "resetDebugCounters":
                        case "setDebugCounter":
                        case "setDebugFlag":
                        case "openWhatsNewFeature":
                        case "openViewIndexEntry":
                        // Efficiency: replay handshake for Repository PR value updates, which this
                        // host never sends (the What's New handshakes it also posts are listed above).
                        case "efficiencyWebviewReady":
                        // Efficiency: posted only by controls that are not rendered here. The
                        // Repository PRs hint is hidden by ThemedHtmlBuilder, and the TTFT tab
                        // needs ttftAvailable, which the CLI payload sets to false.
                        case "showUsageAnalysisRepoPrs":
                        case "analyzeTtft":
                            break;

                        default:
                            Utilities.OutputLogger.LogWarning($"Unknown WebMessage command: {cmd}");
                            break;
                    }
                });
            }
            catch (Exception parseEx) { Utilities.OutputLogger.LogWarning($"OnWebMessageReceived: malformed message — {parseEx.Message}"); }
        }

        /// <summary>Where the Diagnostics view's "Open GitHub Issue" button goes.</summary>
        private const string NewIssueUrl = "https://github.com/rajbos/ai-engineering-fluency/issues/new";

        /// <summary>
        /// Copies the diagnostic report shown in the Diagnostics view to the clipboard.
        /// The text is read from the payload the view was built from, so what is copied is
        /// what is on screen.
        /// </summary>
        private async Task CopyDiagnosticReportAsync()
        {
            var report = DiagnosticsMessages.ReadReport(CliBridge.GetCachedDiagnosticsJson());
            if (string.IsNullOrEmpty(report))
            {
                Utilities.OutputLogger.LogWarning("Copy report: no diagnostic report is loaded");
                return;
            }

            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
            try { System.Windows.Clipboard.SetText(report); }
            catch (Exception ex) { Utilities.OutputLogger.LogWarning($"Clipboard copy failed: {ex.Message}"); }
        }

        /// <summary>
        /// Shows a path the Diagnostics view named in Explorer. Revealing never opens or runs
        /// the target, and <see cref="DiagnosticsMessages.ResolveRevealTarget"/> refuses
        /// anything that is not an existing local file or folder.
        /// </summary>
        private static void RevealInExplorer(string? requested)
        {
            var target = DiagnosticsMessages.ResolveRevealTarget(requested);
            if (target == null)
            {
                Utilities.OutputLogger.LogWarning("Refused to reveal a path from the webview: not an existing local file or folder.");
                return;
            }
            try
            {
                var arguments = Directory.Exists(target) ? $"\"{target}\"" : $"/select,\"{target}\"";
                System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo("explorer.exe", arguments)
                {
                    UseShellExecute = false,
                });
            }
            catch (Exception ex)
            {
                Utilities.OutputLogger.LogWarning($"Failed to reveal a path in Explorer: {ex.Message}");
            }
        }

        /// <summary>
        /// Handles the maturity bundle's <c>shareToSocial</c> message, as the VS Code host does:
        /// puts the rendered share card (PNG) on the clipboard and opens the platform's compose
        /// page for the user to paste into. The platform is checked against a fixed allow-list
        /// and the URL comes from that list, never from the webview.
        /// </summary>
        private async Task ShareFluencyCardAsync(string? platform, string? dataUrl)
        {
            if (!Utilities.FluencyShare.TryGetTarget(platform, out var platformName, out var shareUrl))
            {
                Utilities.OutputLogger.LogWarning("Fluency share: unknown platform, ignored");
                return;
            }
            if (!Utilities.FluencyShare.TryDecodePngDataUrl(dataUrl, out var pngBytes))
            {
                Utilities.OutputLogger.LogWarning("Fluency share: share card is not a valid PNG data URL, ignored");
                return;
            }

            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
            try
            {
                var image = new System.Windows.Media.Imaging.BitmapImage();
                using (var stream = new MemoryStream(pngBytes))
                {
                    image.BeginInit();
                    image.CacheOption  = System.Windows.Media.Imaging.BitmapCacheOption.OnLoad;
                    image.StreamSource = stream;
                    image.EndInit();
                }
                image.Freeze();
                System.Windows.Clipboard.SetImage(image);
            }
            catch (Exception ex)
            {
                Utilities.OutputLogger.LogWarning($"Fluency share: could not copy the share card to the clipboard: {ex.Message}");
                return;
            }

            OpenInBrowser(shareUrl);
            Utilities.OutputLogger.Log($"Shared fluency score to {platformName} (share card image copied to clipboard)");
        }

        /// <summary>Handles the bundle's <c>copyText</c> message (the "copy summary" buttons): bounded text to the clipboard.</summary>
        private async Task CopyTextToClipboardAsync(string? text)
        {
            if (!Utilities.FluencyShare.IsCopyTextAllowed(text))
            {
                Utilities.OutputLogger.LogWarning("copyText: empty or oversized text, ignored");
                return;
            }

            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
            try { System.Windows.Clipboard.SetText(text!); }
            catch (Exception ex) { Utilities.OutputLogger.LogWarning($"Clipboard copy failed: {ex.Message}"); }
        }
    }
}
