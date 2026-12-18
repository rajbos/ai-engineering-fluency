using System;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net;
using System.Reflection;
using System.Text.Json;

namespace AIEngineeringFluency.WebBridge
{
    /// <summary>
    /// Builds the full HTML page that hosts a compiled webview bundle.
    ///
    /// Layout injected before the bundle script:
    ///   &lt;style&gt;  — VS theme colours mapped to --vscode-* CSS variables
    ///   &lt;script&gt; — vscode-shim.js (acquireVsCodeApi + WebView2 relay)
    ///   &lt;script&gt; — window.__INITIAL_{VIEW}__ = &lt;statsJson&gt;;
    ///
    /// The bundle is loaded from the virtual-host mapping:
    ///   https://copilot-tracker.local/{view}.js
    /// (mapped by TokenTrackerControl to the local webview/ install folder)
    /// </summary>
    internal static class ThemedHtmlBuilder
    {
        // ── Public API ─────────────────────────────────────────────────────────

        /// <summary>
        /// Returns a complete HTML document for <paramref name="view"/>.
        ///
        /// <paramref name="statsJson"/> must already be a serialised JSON string.
        /// </summary>
        public static string Build(string view, string statsJson) => Build(view, statsJson, inlinePayload: true);

        /// <summary>
        /// WebView2's <c>NavigateToString</c> rejects documents over 2 MB. Stay well under it:
        /// the limit is in bytes and the page is measured here before it is handed over.
        /// </summary>
        internal const int MaxInlineHtmlBytes = 1_500_000;

        /// <summary>True when <paramref name="html"/> is too large to load with <c>NavigateToString</c>.</summary>
        internal static bool ExceedsInlineLimit(string html)
            => System.Text.Encoding.UTF8.GetByteCount(html) > MaxInlineHtmlBytes;

        /// <summary>
        /// The statement that exposes a view's payload to its bundle, for a host that injects it
        /// separately from the page (see <see cref="Build(string, string, bool)"/>). Angle
        /// brackets are escaped exactly as for the inline form.
        /// </summary>
        internal static string BuildPayloadScript(string view, string statsJson)
            => "window." + ViewToGlobalKey(view) + " = " + EscapeJsonForScript(statsJson) + ";";

        /// <summary>Prevent &lt;/script&gt; injection in a JSON payload (OWASP XSS defence).</summary>
        private static string EscapeJsonForScript(string json)
            => json.Replace("<", "\\u003c").Replace(">", "\\u003e");

        /// <summary>
        /// As <see cref="Build(string, string)"/>, but with <paramref name="inlinePayload"/> false the
        /// payload is left out of the page: the host must define the view's global before the page's
        /// scripts run (<see cref="BuildPayloadScript"/>). Used when the payload would push the page
        /// past <see cref="MaxInlineHtmlBytes"/>.
        /// </summary>
        internal static string Build(string view, string statsJson, bool inlinePayload)
        {
            // Every inline and bundle <script> carries this per-page nonce and the CSP
            // allows nothing else, so injected markup cannot run script (WV-03).
            var nonce     = NewNonce();
            var shim      = LoadShim();
            string themeCss;
            try   { themeCss = BuildThemeCss(); }
            catch { themeCss = BuildFallbackThemeCss(); }
            var globalKey  = ViewToGlobalKey(view);
            var vsHideJs   = BuildVsHideScript(view, nonce);
            var vsHideCss  = BuildVsHideCss(view);
            var jsonGlobals = BuildJsonGlobalsScript(nonce);
            var localizationScript = BuildLocalizationScript(globalKey, nonce);
            var vsNavJs    = BuildVsNavScript(view, globalKey, nonce);

            var payloadScript = inlinePayload
                ? "<script nonce=\"" + nonce + "\">" + Environment.NewLine
                  + "window." + globalKey + " = " + EscapeJsonForScript(statsJson) + ";" + Environment.NewLine
                  + "</script>"
                : string.Empty;

            return $@"<!DOCTYPE html>
<html lang=""{LocalizationLocale()}"">
<head>
<meta charset=""UTF-8"">
<meta http-equiv=""Content-Security-Policy""
      content=""default-src 'none';
               script-src 'nonce-{nonce}';
               style-src  'unsafe-inline';
               img-src    data: https:;
               connect-src 'none';"">
<style>
{themeCss}
html, body {{ margin: 0; padding: 0; height: 100%; overflow: auto; }}
/* Details: the Wrapped year-in-review is a VS Code panel (three.js scene, team-server sharing) */
#btn-wrapped {{ display: none !important; }}
/* Usage: tool families are a VS Code setting */
#btn-open-tool-families-settings {{ display: none !important; }}
/* Maturity: hide VS Code Marketplace MCP discovery button (not available in Visual Studio) */
.mcp-discover-btn {{ display: none !important; }}
/* Maturity: social-share buttons and the repo create-an-issue link ARE supported in
   Visual Studio (handled by the C# host). Hide only the controls that need infrastructure
   we do not ship: the Export dropdown (image/PDF/PPTX) and Share-to-Issue (GitHub auth). */
#btn-export-toggle, .export-dropdown-container, #export-dropdown, #btn-share-issue {{ display: none !important; }}
/* Efficiency: the Value tab's ""connect GitHub and open Repository PRs"" hint needs GitHub
   sign-in and the Repository PRs tab, neither of which this host has. */
#btn-open-repo-prs, .value-hint {{ display: none !important; }}
{vsHideCss}
</style>
<script nonce=""{nonce}"">
{shim}
</script>
{payloadScript}
{localizationScript}
{vsNavJs}
{jsonGlobals}
</head>
<body>
<div id=""root""></div>
<script nonce=""{nonce}"" src=""https://copilot-tracker.local/{view}.js""></script>
{vsHideJs}
<script nonce=""{nonce}"">
// Relay unhandled JS errors back to the VS extension output window
(function(){{
  window.onerror = function(msg, src, line, col) {{
    if (window.chrome && window.chrome.webview) {{
      window.chrome.webview.postMessage({{ command: 'jsError', message: String(msg), source: String(src || ''), line: line || 0 }});
    }}
    return false;
  }};
  window.onunhandledrejection = function(e) {{
    if (window.chrome && window.chrome.webview) {{
      window.chrome.webview.postMessage({{ command: 'jsError', message: String(e.reason || 'unhandled rejection'), source: 'Promise', line: 0 }});
    }}
  }};
}})();
</script></body>
</html>";
        }

        /// <summary>
        /// Returns a small inline script that hides VS-unsupported sections after the
        /// bundle has rendered them into the DOM.  Uses a MutationObserver so it still
        /// works even when the bundle renders asynchronously.
        /// </summary>
        internal static string BuildVsHideScript(string view, string nonce)
        {
            if (view == "maturity") { return BuildVsHideScriptMaturity(nonce); }
            if (view == "diagnostics") { return BuildSessionFilesLoadedScript(nonce); }
            if (view != "usage") { return string.Empty; }

            // The Usage view's payload comes from the CLI (`usage-analysis --json`), which carries
            // insights, today's/recent sessions, the customization matrix and tool curation — so
            // the Insights, Recent Sessions and Workspace Health tabs are shown. (The CLI does
            // not analyse Copilot memory files, so that Workspace Health section stays absent.)
            // What stays out needs infrastructure this host does not have:
            //  - Repository PRs and Cloud Agent tabs: GitHub sign-in and the GitHub API.
            //  - Missed Potential: the CLI never scans for non-Copilot instruction files, so the
            //    section's empty state would claim "nothing missing" without having looked.
            //  - Repository Hygiene: the analysis is run by the VS Code extension host.
            //  - Recent Sessions' "Last 90 days": the CLI payload carries today, 7 days, 30 days
            //    and the current month. Any other period makes the view ask the host to load
            //    it (loadRecentSessions), which nothing here answers, leaving "Loading…" up.
            // These are REMOVED from the DOM rather than hidden: the view picks the tab to open in
            // a group by looking for its panel element, so a merely hidden Repository PRs panel
            // would still be activated (and un-hidden) when the GitHub group is clicked.
            //
            // The CSS hides controls whose messages only the VS Code host answers: insight
            // state/action buttons (state lives in VS Code global state; actions are VS Code
            // command ids) and "open file" / "manage extension" links. Session titles stay
            // clickable: the host answers openSessionFile by revealing the file in Explorer.
            return @"<style>
.insight-action-btn, .curation-file-btn, .server-memory-open-btn { display: none !important; }
</style>
<script nonce=""" + nonce + @""">
(function () {
  var REMOVED_TABS = ['repos', 'agent'];
  var REMOVED_SECTIONS = ['section-missed-potential', 'section-repo-hygiene'];
  var REMOVED_SESSION_PERIODS = ['last90'];
  function removeUnsupported() {
    REMOVED_TABS.forEach(function(tab) {
      var btn = document.querySelector('.tab-button[data-tab=""' + tab + '""]');
      if (btn) { btn.remove(); }
      var panel = document.getElementById('tab-panel-' + tab);
      if (panel) { panel.remove(); }
    });
    REMOVED_SECTIONS.forEach(function(id) {
      var el = document.getElementById(id);
      if (el) { el.remove(); }
    });
    REMOVED_SESSION_PERIODS.forEach(function(period) {
      var option = document.querySelector('#sessions-lookback option[value=""' + period + '""]');
      if (option) { option.remove(); }
    });
  }

  // The bundle re-renders its layout on every stats update, so keep removing.
  var observer = new MutationObserver(function() { removeUnsupported(); });
  observer.observe(document.body, { childList: true, subtree: true });
  removeUnsupported();
})();
</script>";
        }

        /// <summary>
        /// Selectors of the Diagnostics controls Visual Studio cannot act on. Everything
        /// else in the view (report, copy, open issue, session folders, cache) is shown.
        /// </summary>
        internal static readonly string[] DiagnosticsHiddenSelectors =
        {
            // Session Files tab: the per-session table is not in the CLI's diagnostics payload.
            ".tab[data-tab=\"sessions\"]", "#tab-sessions",
            // Path Analyzer tab: needs a folder picker and an analysis run (pickFolder, analyzeFolder).
            ".tab[data-tab=\"path-analyzer\"]", "#tab-path-analyzer",
            // Pricing check tab: aggregates the per-session data above (analyzeModelUsage).
            ".tab[data-tab=\"model-usage\"]", "#tab-model-usage",
            // Usage sources tab: compares against Copilot CLI OpenTelemetry data, which the
            // CLI's diagnostics payload does not carry, so it would only show its intro.
            ".tab[data-tab=\"otel-delta\"]", "#tab-otel-delta",
            // Settings group: VS Code status-bar settings, backend sync and GitHub sign-in.
            ".group-tab[data-group=\"settings\"]", ".leaf-tabs[data-group=\"settings\"]",
            "#tab-display", "#tab-backend", "#tab-github", "#tab-debug",
            // Cache and state resets: the CLI cache and VS Code global state are not reset from here.
            "#btn-clear-cache", "#btn-clear-cache-tab",
            "#btn-reset-insights-tab", "#btn-reset-discovered-editors", "#btn-reset-debug-counters",
            // Links that open a VS Code editor tab or file a new-editor report.
            ".view-formatted-link", ".report-editor-link",
        };

        /// <summary>
        /// Returns view-specific CSS that hides controls Visual Studio cannot act on.
        /// Scoped to one view so a selector cannot hide a same-named control elsewhere.
        /// </summary>
        internal static string BuildVsHideCss(string view)
        {
            if (view != "diagnostics") { return string.Empty; }
            return "/* Diagnostics: hide controls that need VS Code, GitHub sign-in or per-session data */\n"
                 + string.Join(",\n", DiagnosticsHiddenSelectors) + " { display: none !important; }";
        }

        /// <summary>
        /// The Diagnostics view reads an empty initial session list as "still loading" and
        /// waits for the host's <c>sessionFilesLoaded</c> message. This host has no
        /// per-session list to send later, so the page posts the completion message to
        /// itself once the bundle has registered its listener.
        /// </summary>
        private static string BuildSessionFilesLoadedScript(string nonce)
        {
            return @"<script nonce=""" + nonce + @""">
window.postMessage({ command: 'sessionFilesLoaded', detailedSessionFiles: [] }, '*');
</script>";
        }

        /// <summary>
        /// Returns a JS block for the maturity view that rewrites VS Code-specific MCP
        /// registry links to IDE-neutral GitHub Copilot docs links.
        /// </summary>
        private static string BuildVsHideScriptMaturity(string nonce)
        {
            // Replace "VS Code MCP registry" anchor text/hrefs with the GitHub Copilot MCP docs.
            // Done via MutationObserver so it runs after the bundle renders asynchronously.
            return @"<script nonce=""" + nonce + @""">
(function () {
  var GITHUB_MCP_DOCS = 'https://docs.github.com/en/copilot/customizing-copilot/using-model-context-protocol-with-github-copilot';

  function fixMcpLinks() {
    document.querySelectorAll('a').forEach(function(a) {
      var href = a.getAttribute('href') || '';
      var text = a.textContent || '';
      // Rewrite VS Code MCP registry links to GitHub Copilot MCP docs
      if (href.indexOf('code.visualstudio.com') !== -1 && href.indexOf('mcp') !== -1) {
        a.setAttribute('href', GITHUB_MCP_DOCS);
        a.setAttribute('target', '_blank');
      }
      // Replace display text that mentions VS Code specifically
      if (text.indexOf('VS Code MCP registry') !== -1) {
        a.textContent = text.replace('VS Code MCP registry', 'GitHub Copilot MCP docs');
      }
    });
  }

  var observer = new MutationObserver(function() { fixMcpLinks(); });
  observer.observe(document.body, { childList: true, subtree: true });
  fixMcpLinks();
})();
</script>";
        }
        /// <summary>Button id the Work view's navigation entry posts back as <c>extensionPointAction.buttonId</c>.</summary>
        internal const string WorkItemsButtonId = "work-items";

        /// <summary>
        /// Returns the inline script that makes the Work view reachable, and leavable.
        /// </summary>
        /// <remarks>
        /// The Work view is a standalone panel in VS Code (opened by a command), so the shared
        /// navigation row has no button for it and the view itself has no navigation row.
        /// Every other view gets a "Work" button through the bundles' own extension-point
        /// mechanism (<c>window.__EXTENSION_POINT_BUTTONS__</c>, see
        /// <c>vscode-extension/src/webview/shared/extensionPoints.ts</c>), which posts
        /// <c>extensionPointAction</c> back to the host. The Work view gets a "Details" button
        /// added to its header, since nothing in that bundle leads back to the other views.
        /// Labels come from the payload's localization dictionary, with an English fallback.
        /// Must be emitted after the localization script and before the bundle runs.
        /// </remarks>
        internal static string BuildVsNavScript(string view, string globalKey, string nonce)
        {
            var label = @"
  var d = window." + globalKey + @";
  var loc = d && typeof d === 'object' ? d.localization : null;
  function label(key, fallback) { return loc && typeof loc[key] === 'string' ? loc[key] : fallback; }";

            if (view != "work-items")
            {
                return @"<script nonce=""" + nonce + @""">
(function () {" + label + @"
  window.__EXTENSION_POINT_BUTTONS__ = [{ id: '" + WorkItemsButtonId + @"', label: label('workItems.title', 'Work') }];
})();
</script>";
            }

            // The view rebuilds its whole root on every render, so the button is re-added by a
            // MutationObserver rather than once.
            //
            // The style gives the row expand/collapse chevrons a text glyph: the bundle draws
            // them with codicon classes, and this host ships neither the codicon CSS nor its font.
            //
            // The state block keeps the view's filters across page loads. The shim holds
            // setState in page memory only, and every visit to the view is a new document, so
            // each change is reported to the host (vsViewState), which puts the last one back
            // in place of the placeholder when it next loads the page (ApplyViewState).
            return @"<style>
.expand-toggle .codicon { display: inline-block; width: 1em; font: inherit !important; }
.expand-toggle .codicon-chevron-right::before { content: '\25B8' !important; }
.expand-toggle .codicon-chevron-down::before { content: '\25BE' !important; }
</style>
<script nonce=""" + nonce + @""">
(function () {" + label + @"
  var api = acquireVsCodeApi();
  var saved = " + ViewStatePlaceholder + @";
  if (saved && typeof saved === 'object') { api.setState(saved); }
  var setState = api.setState;
  api.setState = function (state) {
    setState(state);
    if (window.chrome && window.chrome.webview) { window.chrome.webview.postMessage({ command: 'vsViewState', state: state }); }
  };
  function addBackButton() {
    var header = document.querySelector('.header');
    if (!header || document.getElementById('vs-btn-details')) { return; }
    var button = document.createElement('vscode-button');
    button.id = 'vs-btn-details';
    button.setAttribute('appearance', 'secondary');
    button.textContent = label('nav.btnDetails', 'Details');
    button.addEventListener('click', function () {
      if (window.chrome && window.chrome.webview) { window.chrome.webview.postMessage({ command: 'showDetails' }); }
    });
    var refresh = document.getElementById('btn-refresh');
    if (refresh && refresh.parentElement === header) {
      // Group the two buttons on the right; the header spreads its direct children apart.
      var group = document.createElement('div');
      group.style.cssText = 'display:flex;gap:8px;align-items:center;';
      header.insertBefore(group, refresh);
      group.appendChild(button);
      group.appendChild(refresh);
    } else {
      header.appendChild(button);
    }
  }
  document.addEventListener('DOMContentLoaded', function () {
    new MutationObserver(addBackButton).observe(document.body, { childList: true, subtree: true });
    addBackButton();
  });
})();
</script>";
        }

        /// <summary>Stands for "no saved state" in a built Work page until <see cref="ApplyViewState"/> fills it in.</summary>
        internal const string ViewStatePlaceholder = "null/*vs-view-state*/";

        private const int MaxViewStateLength = 2000;

        /// <summary>
        /// Turns the state a page reported (<c>vsViewState</c>) into JSON that is safe to place
        /// inside an inline script: objects only, size-capped, and re-serialized so that
        /// <c>&lt;</c>, <c>&gt;</c> and <c>&amp;</c> are escaped. Returns <c>null</c> for anything else.
        /// </summary>
        internal static string? SanitizeViewState(JsonElement state)
        {
            if (state.ValueKind != JsonValueKind.Object) { return null; }
            var json = JsonSerializer.Serialize(state);
            return json.Length <= MaxViewStateLength ? json : null;
        }

        /// <summary>Puts a sanitized saved state into a built page; without one the page keeps its defaults.</summary>
        /// <remarks>
        /// Only the last occurrence is replaced: that is the Work nav script, which <see cref="Build"/>
        /// places after the payload script. The payload carries session data (titles, branch names), so
        /// the placeholder text could also appear inside one of its JSON strings; replacing that copy
        /// would put unescaped quotes from the state into the middle of a string literal in a script
        /// the page's nonce allows to run.
        /// </remarks>
        internal static string ApplyViewState(string html, string? stateJson)
        {
            if (string.IsNullOrEmpty(stateJson)) { return html; }
            var at = html.LastIndexOf(ViewStatePlaceholder, StringComparison.Ordinal);
            return at < 0 ? html : html.Substring(0, at) + stateJson + html.Substring(at + ViewStatePlaceholder.Length);
        }

        public static string BuildLoadingHtml(string view)
        {
            string themeCss;
            try   { themeCss = BuildThemeCss(); }
            catch { themeCss = BuildFallbackThemeCss(); }
            return $@"<!DOCTYPE html>
<html lang=""en"">
<head>
<meta charset=""UTF-8"">
<meta http-equiv=""Content-Security-Policy""
      content=""default-src 'none'; style-src 'unsafe-inline';"">
<style>
{themeCss}
html, body {{
    margin: 0; padding: 0; height: 100%; overflow: hidden;
    background: var(--vscode-editor-background);
    color: var(--vscode-editor-foreground);
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
}}
.loading {{
    display: flex; flex-direction: column;
    align-items: center; justify-content: center;
    height: 100vh; gap: 16px;
}}
.spinner {{
    width: 32px; height: 32px;
    border: 3px solid var(--vscode-panel-border);
    border-top-color: var(--vscode-button-background);
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
}}
@keyframes spin {{ to {{ transform: rotate(360deg); }} }}
.message {{ color: var(--vscode-descriptionForeground); font-size: 13px; }}
</style>
</head>
<body>
<div class=""loading"">
  <div class=""spinner""></div>
  <div class=""message"">Loading Copilot usage data…</div>
</div>
</body>
</html>";
        }

        /// <summary>
        /// Returns a lightweight HTML page that displays an error message when data
        /// could not be loaded.
        /// </summary>
        public static string BuildErrorHtml(string message)
        {
            string themeCss;
            try   { themeCss = BuildThemeCss(); }
            catch { themeCss = BuildFallbackThemeCss(); }
            var safeMsg   = WebUtility.HtmlEncode(message);
            return $@"<!DOCTYPE html>
<html lang=""en"">
<head>
<meta charset=""UTF-8"">
<meta http-equiv=""Content-Security-Policy""
      content=""default-src 'none'; style-src 'unsafe-inline';"">
<style>
{themeCss}
html, body {{
    margin: 0; padding: 0; height: 100%; overflow: auto;
    background: var(--vscode-editor-background);
    color: var(--vscode-editor-foreground);
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
}}
.error-container {{
    display: flex; flex-direction: column;
    align-items: center; justify-content: center;
    height: 100vh; gap: 12px; padding: 24px; box-sizing: border-box;
    text-align: center;
}}
.error-icon  {{ font-size: 32px; }}
.error-title {{ font-size: 15px; font-weight: 600; }}
.error-detail {{
    font-size: 12px; color: var(--vscode-descriptionForeground);
    max-width: 480px; white-space: pre-wrap; word-break: break-word;
}}
</style>
</head>
<body>
<div class=""error-container"">
  <div class=""error-icon"">&#x26A0;</div>
  <div class=""error-title"">Error loading Copilot usage data</div>
  <div class=""error-detail"">{safeMsg}</div>
</div>
</body>
</html>";
        }

        // ── Private helpers ────────────────────────────────────────────────────

        /// <summary>
        /// A fresh CSP nonce: 16 cryptographically random bytes, base64-encoded.
        /// </summary>
        internal static string NewNonce()
        {
            var bytes = new byte[16];
            using (var rng = System.Security.Cryptography.RandomNumberGenerator.Create())
            {
                rng.GetBytes(bytes);
            }
            return Convert.ToBase64String(bytes);
        }

        internal static string ViewToGlobalKey(string view)
            => view switch
            {
                "details"       => "__INITIAL_DETAILS__",
                "chart"         => "__INITIAL_CHART__",
                "usage"         => "__INITIAL_USAGE__",
                "diagnostics"   => "__INITIAL_DIAGNOSTICS__",
                "environmental" => "__INITIAL_ENVIRONMENTAL__",
                "maturity"      => "__INITIAL_MATURITY__",
                "fluency-level-viewer" => "__INITIAL_FLUENCY_LEVEL_DATA__",
                "efficiency"    => "__INITIAL_EFFICIENCY__",
                "work-items"    => "__INITIAL_WORK_ITEMS__",
                _               => "__INITIAL_DETAILS__",
            };

        /// <summary>
        /// The locale whose webview strings this host will render.
        /// </summary>
        /// <remarks>
        /// Only locales we actually ship a dictionary for are returned. Declaring
        /// the raw UI culture would label English text as, say, French and send
        /// assistive technology down the wrong pronunciation rules — the exact
        /// mismatch <c>&lt;html lang&gt;</c> exists to prevent.
        /// </remarks>
        private static string LocalizationLocale()
        {
            foreach (var candidate in LocalizationCandidates())
            {
                if (File.Exists(LocalizationFilePath(candidate))) { return candidate; }
            }
            return "en";
        }

        /// <summary>
        /// Completes the panel payload with the webview string dictionary.
        /// </summary>
        /// <remarks>
        /// The webview bundles localize themselves from <c>initialData.localization</c>.
        /// Only the VS Code extension ever supplied that, so this extension — which
        /// redistributes the very same bundles — rendered their built-in English
        /// fallback regardless of the Visual Studio display language. The dictionaries
        /// are staged next to the bundles by vscode-extension/esbuild.js.
        ///
        /// Emitted as a guarded assignment rather than merged into the JSON so it is a
        /// no-op when there is no payload, instead of creating an empty object the
        /// bundle would mistake for real data. Returns an empty string (not a broken
        /// script) when the sidecar is missing, matching BuildJsonGlobalsScript's
        /// tolerance of a first run before the webview build has produced its files.
        /// </remarks>
        private static string BuildLocalizationScript(string globalKey, string nonce)
        {
            try
            {
                foreach (var candidate in LocalizationCandidates())
                {
                    var filePath = LocalizationFilePath(candidate);
                    if (!File.Exists(filePath)) { continue; }
                    var dictionary = File.ReadAllText(filePath)
                        .Replace("<", "\\u003c")
                        .Replace(">", "\\u003e");
                    return "<script nonce=\"" + nonce + "\">" + Environment.NewLine
                         + "(function () { var d = window." + globalKey + ";"
                         + " if (d && typeof d === 'object') { d.localization = " + dictionary + "; } })();" + Environment.NewLine
                         + "</script>";
                }
            }
            catch { /* fall through: an unlocalized panel beats a broken one */ }
            return string.Empty;
        }

        /// <summary>
        /// Display-language candidates, most specific first, always ending in English.
        /// </summary>
        /// <remarks>
        /// The exact-tag-then-bare-language list this replaced sent <c>zh-Hans</c> and
        /// <c>zh-Hans-CN</c> to English even though a <c>zh-cn</c> sidecar ships, because
        /// neither is a prefix of it (raised in review on #2138). Script decides, not
        /// region: <c>zh-SG</c> is Simplified and should get the bundle, while
        /// <c>zh-TW</c>, <c>zh-HK</c> and <c>zh-MO</c> are Traditional and must not —
        /// serving Traditional readers Simplified text is worse than serving English.
        ///
        /// Mirrors resolveLocaleId() in vscode-extension/src/l10nCore.ts, which reaches
        /// the same answer through Intl.Locale.maximize().
        /// </remarks>
        private static string[] LocalizationCandidates()
        {
            var culture = CultureInfo.CurrentUICulture;
            var candidates = new System.Collections.Generic.List<string> { culture.Name.ToLowerInvariant() };
            if (IsSimplifiedChinese(culture)) { candidates.Add("zh-cn"); }
            candidates.Add("en");
            return candidates.Distinct().ToArray();
        }

        /// <summary>
        /// True for Chinese cultures written in Simplified script.
        /// </summary>
        /// <remarks>
        /// An explicit Hans/Hant script subtag wins. With no script, the region decides:
        /// Taiwan, Hong Kong and Macau are Traditional, everything else Simplified.
        /// </remarks>
        private static bool IsSimplifiedChinese(CultureInfo culture)
        {
            if (!string.Equals(culture.TwoLetterISOLanguageName, "zh", StringComparison.OrdinalIgnoreCase))
            {
                return false;
            }
            var parts = culture.Name.Split('-');
            foreach (var part in parts)
            {
                if (string.Equals(part, "Hans", StringComparison.OrdinalIgnoreCase)) { return true; }
                if (string.Equals(part, "Hant", StringComparison.OrdinalIgnoreCase)) { return false; }
            }
            var region = parts.Length > 1 ? parts[parts.Length - 1].ToUpperInvariant() : string.Empty;
            return region != "TW" && region != "HK" && region != "MO";
        }

        private static string LocalizationFilePath(string locale)
        {
            return Path.Combine(
                Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location)!,
                "webview",
                "localization." + locale + ".json");
        }

        /// <summary>
        /// Reads the JSON config sidecar files from the installed webview directory and
        /// returns an inline &lt;script&gt; block that sets the corresponding window globals.
        /// The webview bundles read these globals instead of bundling the JSON inline.
        /// Falls back gracefully if any file is missing (e.g. first run before build).
        /// </summary>
        private static string BuildJsonGlobalsScript(string nonce)
        {
            try
            {
                var webviewDir = Path.Combine(
                    Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location)!,
                    "webview");

                var entries = new (string file, string key)[]
                {
                    ("tokenEstimators.json", "__TOKEN_ESTIMATORS__"),
                    ("modelPricing.json",    "__MODEL_PRICING__"),
                    ("toolNames.json",       "__TOOL_NAMES__"),
                    ("automaticTools.json",  "__AUTOMATIC_TOOLS__"),
                };

                var sb = new System.Text.StringBuilder("<script nonce=\"" + nonce + "\">\n");
                foreach (var (file, key) in entries)
                {
                    var filePath = Path.Combine(webviewDir, file);
                    if (!File.Exists(filePath)) { continue; }
                    var content = File.ReadAllText(filePath)
                        .Replace("<", "\\u003c")
                        .Replace(">", "\\u003e");
                    sb.AppendLine($"window.{key} = {content};");
                }
                sb.Append("</script>");
                return sb.ToString();
            }
            catch
            {
                return "<!-- JSON config globals unavailable -->";
            }
        }

        private static string LoadShim()
        {
            var asm  = Assembly.GetExecutingAssembly();
            // Resource name = default namespace + relative path with '.' separators
            using var stream = asm.GetManifestResourceStream(
                "AIEngineeringFluency.WebBridge.vscode-shim.js");

            if (stream == null) { return "/* vscode-shim.js not found */"; }

            using var reader = new StreamReader(stream);
            return reader.ReadToEnd();
        }

        // ── Theme CSS ──────────────────────────────────────────────────────────

        /// <summary>
        /// Returns CSS using only hardcoded dark-theme fallback values.
        /// Used when the VS Shell assembly is not available (e.g. unit tests).
        /// </summary>
        private static string BuildFallbackThemeCss() => @":root {
    --vscode-editor-background:              #1e1e1e;
    --vscode-editor-foreground:              #d4d4d4;
    --vscode-sideBar-background:             #252526;
    --vscode-editorWidget-background:        #252526;
    --vscode-descriptionForeground:          #808080;
    --vscode-disabledForeground:             #6b6b6b;
    --vscode-panel-border:                   #3f3f46;
    --vscode-widget-border:                  #3f3f46;
    --vscode-button-background:              #0e639c;
    --vscode-button-foreground:              #ffffff;
    --vscode-button-hoverBackground:         #1177bb;
    --vscode-button-secondaryBackground:     #3a3d41;
    --vscode-button-secondaryForeground:     #d4d4d4;
    --vscode-button-secondaryHoverBackground:#45494e;
    --vscode-badge-background:               #0e639c;
    --vscode-badge-foreground:               #ffffff;
    --vscode-focusBorder:                    #0e639c;
    --vscode-list-hoverBackground:           #2a2d2e;
    --vscode-list-activeSelectionBackground: #094771;
    --vscode-list-activeSelectionForeground: #ffffff;
    --vscode-textLink-foreground:            #4fc3f7;
    --vscode-textLink-activeForeground:      #4fc3f7;
    --vscode-charts-foreground:              #d4d4d4;
    --vscode-charts-lines:                   #3f3f46;
    --vscode-charts-red:    #f48771;
    --vscode-charts-blue:   #75beff;
    --vscode-charts-yellow: #cca700;
    --vscode-charts-orange: #d18616;
    --vscode-charts-green:  #89d185;
    --vscode-charts-purple: #b180d7;
}";

        private static string BuildThemeCss()
        {
            // Attempt to read VS environment colours via the PlatformUI API.
            // Fall back to sensible dark-theme defaults on any failure.
            var bg        = TryGetVsColor(
                                Microsoft.VisualStudio.PlatformUI.EnvironmentColors.ToolWindowBackgroundColorKey,
                                "#1e1e1e");
            var fg        = TryGetVsColor(
                                Microsoft.VisualStudio.PlatformUI.EnvironmentColors.ToolWindowTextColorKey,
                                "#d4d4d4");
            var sidebarBg = TryGetVsColor(
                                Microsoft.VisualStudio.PlatformUI.EnvironmentColors.EnvironmentBackgroundColorKey,
                                "#252526");
            var border    = TryGetVsColor(
                                Microsoft.VisualStudio.PlatformUI.EnvironmentColors.PanelBorderColorKey,
                                "#3f3f46");
            var btnBg     = TryGetVsColor(
                                Microsoft.VisualStudio.PlatformUI.EnvironmentColors.CommandBarMouseOverBackgroundBeginColorKey,
                                "#0e639c");

            return $@":root {{
    --vscode-editor-background:              {bg};
    --vscode-editor-foreground:              {fg};
    --vscode-sideBar-background:             {sidebarBg};
    --vscode-editorWidget-background:        {sidebarBg};
    --vscode-descriptionForeground:          #808080;
    --vscode-disabledForeground:             #6b6b6b;
    --vscode-panel-border:                   {border};
    --vscode-widget-border:                  {border};
    --vscode-button-background:              {btnBg};
    --vscode-button-foreground:              #ffffff;
    --vscode-button-hoverBackground:         #1177bb;
    --vscode-button-secondaryBackground:     #3a3d41;
    --vscode-button-secondaryForeground:     {fg};
    --vscode-button-secondaryHoverBackground:#45494e;
    --vscode-badge-background:               {btnBg};
    --vscode-badge-foreground:               #ffffff;
    --vscode-focusBorder:                    {btnBg};
    --vscode-list-hoverBackground:           #2a2d2e;
    --vscode-list-activeSelectionBackground: #094771;
    --vscode-list-activeSelectionForeground: #ffffff;
    --vscode-textLink-foreground:            #4fc3f7;
    --vscode-textLink-activeForeground:      #4fc3f7;
    --vscode-charts-foreground:              {fg};
    --vscode-charts-lines:                   {border};
    --vscode-charts-red:    #f48771;
    --vscode-charts-blue:   #75beff;
    --vscode-charts-yellow: #cca700;
    --vscode-charts-orange: #d18616;
    --vscode-charts-green:  #89d185;
    --vscode-charts-purple: #b180d7;
}}";
        }

        /// <summary>
        /// Queries the VS theme service for a colour, returns <paramref name="fallback"/> on failure.
        /// Must be called on the UI thread (or will simply fall back).
        /// </summary>
        private static string TryGetVsColor(Microsoft.VisualStudio.Shell.ThemeResourceKey colorKey, string fallback)
        {
            try
            {
                var color = Microsoft.VisualStudio.PlatformUI.VSColorTheme.GetThemedColor(colorKey);
                return $"#{color.R:X2}{color.G:X2}{color.B:X2}";
            }
            catch
            {
                return fallback;
            }
        }
    }
}
