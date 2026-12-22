using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Text.Json;
using System.Threading.Tasks;

namespace AIEngineeringFluency.Data
{
    /// <summary>
    /// Bridges to the bundled CLI executable (<c>ai-engineering-fluency.exe</c>) to
    /// retrieve token usage stats.  This avoids duplicating session discovery, parsing,
    /// and aggregation logic that already lives in the shared TypeScript codebase.
    ///
    /// The CLI exe is a Node.js SEA (Single Executable Application) built from
    /// <c>cli/</c> and copied into <c>cli-bundle/</c> at build time.
    /// </summary>
    internal static class CliBridge
    {
        private const string ExeName          = "ai-engineering-fluency.exe";
        private const int    TimeoutMs        = 60_000;  // 60 s after the cache is warm

        /// <summary>
        /// Time allowed until the CLI has answered once, and for the retry after a timeout. A cold
        /// run parses every session: around three minutes for 8,000 of them, more on a slow machine.
        /// </summary>
        internal const int   InitialTimeoutMs = 600_000; // 10 min

        /// <summary>Shown while the tool window waits for the first CLI run.</summary>
        internal const string FirstLoadMessage =
            "Loading AI Engineering Fluency…\n\nThe first run on a large session history can take several minutes.";

        /// <summary>
        /// Timeout for <c>efficiency --json</c>. It analyzes about three months of sessions on
        /// every run, which took four to seven minutes on a history of 8,000 sessions on a busy
        /// machine even with a warm session cache. Nothing waits on it but the Efficiency view's
        /// own loading overlay, and the user can open another view meanwhile.
        /// </summary>
        private const int    EfficiencyTimeoutMs = 600_000; // 10 min

        /// <summary>
        /// Set to <c>true</c> after the CLI has returned valid data at least once.
        /// Subsequent calls use the shorter <see cref="TimeoutMs"/> because the CLI
        /// reads its own on-disk cache instead of re-scanning all sessions.
        /// </summary>
        private static volatile bool _hasSucceededOnce = false;

        /// <summary>Last successfully fetched stats, used to serve cached data immediately.</summary>
        private static volatile DetailedStats? _cachedStats;
        private static DateTime _cachedStatsAt = DateTime.MinValue;

        /// <summary>
        /// The CLI's details payload exactly as it was printed, kept next to the typed
        /// <see cref="_cachedStats"/>. The details webview is fed from this, so fields the
        /// typed model does not declare (cache tokens, billing-group costs, the budget…)
        /// still reach it.
        /// </summary>
        private static volatile string? _cachedStatsJson;

        /// <summary>Last successfully fetched Diagnostics view JSON, populated by <see cref="GetDiagnosticsJsonAsync"/>.</summary>
        private static volatile string? _cachedDiagnosticsJson;
        private static DateTime _cachedDiagnosticsAt = DateTime.MinValue;
        private static readonly TimeSpan CacheTtl = TimeSpan.FromMinutes(5);

        /// <summary>Last successfully fetched chart JSON, populated by <see cref="GetAllDataAsync"/> or <see cref="GetChartDataJsonAsync"/>.</summary>
        private static volatile string? _cachedChartJson;
        private static DateTime _cachedChartAt = DateTime.MinValue;

        /// <summary>Last successfully fetched usage-analysis JSON, populated by <see cref="GetAllDataAsync"/> or <see cref="GetUsageAnalysisJsonAsync"/>.</summary>
        private static volatile string? _cachedUsageAnalysisJson;
        private static DateTime _cachedUsageAnalysisAt = DateTime.MinValue;

        /// <summary>Last successfully fetched efficiency JSON, populated by <see cref="GetEfficiencyJsonAsync"/>.</summary>
        private static volatile string? _cachedEfficiencyJson;
        private static DateTime _cachedEfficiencyAt = DateTime.MinValue;

        /// <summary>
        /// In-flight Task for <c>efficiency --json</c>, shared by concurrent callers: the command
        /// is the slowest one this bridge runs, so a second process would double a slow cold run.
        /// </summary>
        private static Task<string?>? _inflightEfficiencyTask;
        private static readonly object _efficiencyLock = new object();

        /// <summary>Last successfully fetched maturity data, populated by <see cref="GetAllDataAsync"/> or <see cref="GetMaturityAsync"/>.</summary>
        private static volatile MaturityData? _cachedMaturity;
        private static DateTime _cachedMaturityAt = DateTime.MinValue;

        /// <summary>Last successfully fetched work-items JSON, populated by <see cref="GetWorkItemsJsonAsync"/>.</summary>
        private static volatile string? _cachedWorkItemsJson;
        private static DateTime _cachedWorkItemsAt = DateTime.MinValue;

        /// <summary>
        /// Time allowed for <c>work-items --json</c>. Longer than the other commands: it parses
        /// every session of the last 30 days for cost and correction counts, which on a machine
        /// with a long multi-editor history takes several minutes the first time.
        /// </summary>
        private const int WorkItemsTimeoutMs = 600_000; // 10 min

        /// <summary>
        /// In-flight Task for <c>work-items --json</c>, shared by concurrent callers so that
        /// re-opening the Work view during a long first scan does not start a second one.
        /// </summary>
        private static Task<string?>? _inflightWorkItemsTask;
        private static readonly object _workItemsLock = new object();

        /// <summary>
        /// In-flight Task for <c>usage --json</c>. When a second caller arrives while
        /// this is non-null, it receives the same Task instead of spawning a second process.
        /// Cleared back to <c>null</c> once the Task completes.
        /// </summary>
        private static Task<DetailedStats?>? _inflightUsageTask;
        private static readonly object _usageLock = new object();

        /// <summary>
        /// In-flight Task for <c>all --json</c>. Deduplicated so that concurrent callers
        /// share a single CLI process rather than each spawning their own.
        /// </summary>
        private static Task? _inflightAllTask;
        private static readonly object _allLock = new object();

        private static string? _workingDirectory;
        private static int _workingDirectoryGeneration;
        private static readonly object _workingDirectoryLock = new object();

        // ── Public API ─────────────────────────────────────────────────────────

        /// <summary>
        /// Folder the CLI runs in — the open solution's folder. The CLI reads the current
        /// directory as "the workspace" for tool curation (its MCP config and skill folders),
        /// so without this it would scan wherever devenv.exe happened to be started.
        /// <c>null</c> (no solution open) leaves the process default.
        /// Changing it drops the cached usage-analysis payload, the only one that depends on it,
        /// and starts a new <see cref="WorkingDirectoryGeneration"/> so a CLI run that began
        /// under the previous folder cannot put its result back.
        /// </summary>
        public static string? WorkingDirectory
        {
            get => _workingDirectory;
            set
            {
                var normalized = string.IsNullOrWhiteSpace(value) ? null : value;
                lock (_workingDirectoryLock)
                {
                    if (string.Equals(_workingDirectory, normalized, StringComparison.OrdinalIgnoreCase)) { return; }
                    _workingDirectory = normalized;
                    _workingDirectoryGeneration++;
                    _cachedUsageAnalysisJson = null;
                }
            }
        }

        /// <summary>
        /// Counts changes of <see cref="WorkingDirectory"/>. Callers capture it before starting
        /// work that depends on the folder and compare afterwards to detect a solution switch.
        /// </summary>
        internal static int WorkingDirectoryGeneration
        {
            get { lock (_workingDirectoryLock) { return _workingDirectoryGeneration; } }
        }

        /// <summary>
        /// Caches a usage-analysis payload produced under <paramref name="generation"/>.
        /// Returns <c>false</c>, caching nothing, when the working directory has changed since:
        /// the payload describes another solution's tool curation.
        /// </summary>
        internal static bool TryCacheUsageAnalysis(string json, int generation)
        {
            lock (_workingDirectoryLock)
            {
                if (generation != _workingDirectoryGeneration) { return false; }
                _cachedUsageAnalysisJson = json;
                _cachedUsageAnalysisAt   = DateTime.UtcNow;
                return true;
            }
        }

        /// <summary>
        /// The directory to start the CLI in: <paramref name="requested"/> when it exists,
        /// otherwise <c>null</c> (inherit) — a stale or deleted solution folder must not make
        /// <see cref="Process.Start()"/> throw.
        /// </summary>
        internal static string? ResolveWorkingDirectory(string? requested)
            => !string.IsNullOrWhiteSpace(requested) && Directory.Exists(requested) ? requested : null;

        /// <summary>
        /// Returns the most recently fetched stats from the in-memory cache, or
        /// <c>null</c> if no successful fetch has completed yet.
        /// </summary>
        public static DetailedStats? GetCachedStats() => _cachedStats;

        /// <summary>
        /// Returns the raw CLI JSON behind <see cref="GetCachedStats"/>, or <c>null</c> if no
        /// successful fetch has completed yet.
        /// </summary>
        public static string? GetCachedDetailsJson() => _cachedStatsJson;

        /// <summary>
        /// Returns the Diagnostics view JSON most recently fetched by
        /// <see cref="GetDiagnosticsJsonAsync"/>, or <c>null</c> if there is none yet.
        /// </summary>
        public static string? GetCachedDiagnosticsJson() => _cachedDiagnosticsJson;

        /// <summary>
        /// Runs the CLI <c>usage --json</c> command and deserializes the result
        /// into a <see cref="DetailedStats"/> instance.
        /// If a call is already in progress, returns the same Task (no duplicate process).
        /// If cached data is still within <see cref="CacheTtl"/>, returns it immediately
        /// without re-running the CLI.
        /// Returns <c>null</c> when the CLI exe is missing or the command fails.
        /// </summary>
        public static Task<DetailedStats?> GetUsageStatsAsync()
        {
            lock (_usageLock)
            {
                // Return fresh cached data without launching the CLI again
                if (_cachedStats != null && (DateTime.UtcNow - _cachedStatsAt) < CacheTtl)
                {
                    Utilities.OutputLogger.Log("CLI bridge: returning in-memory cached stats");
                    return System.Threading.Tasks.Task.FromResult<DetailedStats?>(_cachedStats);
                }

                if (_inflightUsageTask != null)
                {
                    Utilities.OutputLogger.Log("CLI bridge: usage --json already in flight, reusing existing call");
                    return _inflightUsageTask;
                }

                var usageTask = RunGetUsageStatsAsync();
                _inflightUsageTask = usageTask;
                _ = usageTask.ContinueWith(_ =>
                {
                    lock (_usageLock) { _inflightUsageTask = null; }
                });

                return usageTask;
            }
        }

        private static async Task<DetailedStats?> RunGetUsageStatsAsync()
        {
            var exePath = FindCliExe();
            if (exePath == null)
            {
                Utilities.OutputLogger.LogWarning("CLI bridge: bundled exe not found — falling back to built-in parser");
                return null;
            }

            var timeoutMs = FirstAttemptTimeoutMs(_hasSucceededOnce);
            Utilities.OutputLogger.Log($"CLI bridge: running {exePath} usage --json (timeout {timeoutMs / 1000}s)");

            var (exitCode, stdout, stderr) = await RunCliAsync(exePath, "usage --json", timeoutMs);

            if (exitCode != 0)
            {
                Utilities.OutputLogger.LogWarning($"CLI bridge: exit code {exitCode}");
                if (!string.IsNullOrWhiteSpace(stderr))
                {
                    Utilities.OutputLogger.LogWarning($"CLI bridge stderr: {stderr}");
                }
                return null;
            }

            if (string.IsNullOrWhiteSpace(stdout))
            {
                Utilities.OutputLogger.LogWarning("CLI bridge: empty stdout");
                return null;
            }

            try
            {
                var options = new JsonSerializerOptions
                {
                    PropertyNameCaseInsensitive = true,
                };
                var result = JsonSerializer.Deserialize<DetailedStats>(stdout, options);
                if (result != null)
                {
                    _hasSucceededOnce = true;
                    _cachedStatsJson  = stdout.Trim();
                    _cachedStats      = result;
                    _cachedStatsAt    = DateTime.UtcNow;
                    Utilities.OutputLogger.Log("CLI bridge: stats deserialized successfully");
                }
                return result;
            }
            catch (JsonException ex)
            {
                Utilities.OutputLogger.LogError("CLI bridge: JSON parse error", ex);
                return null;
            }
        }

        /// <summary>
        /// Runs the CLI <c>all --json</c> command, which returns data for all views
        /// (details, chart, usage-analysis, fluency) in a single process invocation.
        /// Populates all individual view caches so subsequent <c>Get*Async</c> calls
        /// are served instantly without spawning additional CLI processes.
        /// If a call is already in progress, returns the same Task (no duplicate process).
        /// </summary>
        public static Task GetAllDataAsync()
        {
            lock (_allLock)
            {
                if (_inflightAllTask != null)
                {
                    Utilities.OutputLogger.Log("CLI bridge: all --json already in flight, reusing existing call");
                    return _inflightAllTask;
                }

                var task = RunGetAllDataAsync();
                _inflightAllTask = task;
                _ = task.ContinueWith(_ =>
                {
                    lock (_allLock) { _inflightAllTask = null; }
                });

                return task;
            }
        }

        private static async Task RunGetAllDataAsync()
        {
            var exePath = FindCliExe();
            if (exePath == null)
            {
                Utilities.OutputLogger.LogWarning("CLI bridge: bundled exe not found for all");
                return;
            }

            var generation = WorkingDirectoryGeneration;

            var timeoutMs = FirstAttemptTimeoutMs(_hasSucceededOnce);
            Utilities.OutputLogger.Log($"CLI bridge: running {exePath} all --json (timeout {timeoutMs / 1000}s)");

            var (exitCode, stdout, stderr) = await RunCliAsync(exePath, "all --json", timeoutMs);

            if (exitCode != 0)
            {
                Utilities.OutputLogger.LogWarning($"CLI bridge (all): exit code {exitCode}");
                if (!string.IsNullOrWhiteSpace(stderr))
                    Utilities.OutputLogger.LogWarning($"CLI bridge (all) stderr: {stderr}");
                return;
            }

            if (string.IsNullOrWhiteSpace(stdout))
            {
                Utilities.OutputLogger.LogWarning("CLI bridge (all): empty stdout");
                return;
            }

            try
            {
                var options = new JsonSerializerOptions { PropertyNameCaseInsensitive = true };
                using var doc = JsonDocument.Parse(stdout.Trim());
                var root = doc.RootElement;
                var now  = DateTime.UtcNow;

                if (root.TryGetProperty("details", out var detailsEl))
                {
                    var details = JsonSerializer.Deserialize<DetailedStats>(detailsEl.GetRawText(), options);
                    if (details != null)
                    {
                        _cachedStatsJson = detailsEl.GetRawText();
                        _cachedStats   = details;
                        _cachedStatsAt = now;
                    }
                }

                if (root.TryGetProperty("chart", out var chartEl))
                {
                    _cachedChartJson = chartEl.GetRawText();
                    _cachedChartAt   = now;
                }

                if (root.TryGetProperty("usage", out var usageEl))
                {
                    if (!TryCacheUsageAnalysis(usageEl.GetRawText(), generation))
                    {
                        Utilities.OutputLogger.Log("CLI bridge: solution changed during all --json; usage-analysis result discarded");
                    }
                }

                if (root.TryGetProperty("fluency", out var fluencyEl))
                {
                    var maturity = JsonSerializer.Deserialize<MaturityData>(fluencyEl.GetRawText(), options);
                    if (maturity != null)
                    {
                        _cachedMaturity   = maturity;
                        _cachedMaturityAt = now;
                    }
                }

                _hasSucceededOnce = true;
                Utilities.OutputLogger.Log("CLI bridge: all --json data received and cached");
            }
            catch (JsonException ex)
            {
                Utilities.OutputLogger.LogError("CLI bridge (all): JSON parse error", ex);
            }
        }

        /// <summary>
        /// Runs the CLI <c>chart --json</c> command and returns the raw JSON string.
        /// Returns the in-memory cached value (populated by <see cref="GetAllDataAsync"/>) when
        /// available and fresh, falling back to an individual CLI call otherwise.
        /// Returns <c>null</c> when the CLI exe is missing or the command fails.
        /// </summary>
        public static async Task<string?> GetChartDataJsonAsync()
        {
            // Return from cache if available and fresh
            if (_cachedChartJson != null && (DateTime.UtcNow - _cachedChartAt) < CacheTtl)
            {
                Utilities.OutputLogger.Log("CLI bridge: returning in-memory cached chart data");
                return _cachedChartJson;
            }

            var exePath = FindCliExe();
            if (exePath == null)
            {
                Utilities.OutputLogger.LogWarning("CLI bridge: bundled exe not found for chart");
                return null;
            }

            var timeoutMs = FirstAttemptTimeoutMs(_hasSucceededOnce);
            Utilities.OutputLogger.Log($"CLI bridge: running {exePath} chart --json");

            var (exitCode, stdout, stderr) = await RunCliAsync(exePath, "chart --json", timeoutMs);

            if (exitCode != 0)
            {
                Utilities.OutputLogger.LogWarning($"CLI bridge (chart): exit code {exitCode}");
                if (!string.IsNullOrWhiteSpace(stderr))
                    Utilities.OutputLogger.LogWarning($"CLI bridge (chart) stderr: {stderr}");
                return null;
            }

            if (string.IsNullOrWhiteSpace(stdout))
            {
                Utilities.OutputLogger.LogWarning("CLI bridge (chart): empty stdout");
                return null;
            }

            Utilities.OutputLogger.Log("CLI bridge: chart data received");
            var result = stdout.Trim();
            _cachedChartJson = result;
            _cachedChartAt   = DateTime.UtcNow;
            return result;
        }

        /// <summary>
        /// Runs the CLI <c>usage-analysis --json</c> command and returns the raw JSON string.
        /// Returns the in-memory cached value (populated by <see cref="GetAllDataAsync"/>) when
        /// available and fresh, falling back to an individual CLI call otherwise.
        /// Returns <c>null</c> when the CLI exe is missing or the command fails.
        /// </summary>
        public static async Task<string?> GetUsageAnalysisJsonAsync()
        {
            // Return from cache if available and fresh
            if (_cachedUsageAnalysisJson != null && (DateTime.UtcNow - _cachedUsageAnalysisAt) < CacheTtl)
            {
                Utilities.OutputLogger.Log("CLI bridge: returning in-memory cached usage-analysis data");
                return _cachedUsageAnalysisJson;
            }

            var exePath = FindCliExe();
            if (exePath == null)
            {
                Utilities.OutputLogger.LogWarning("CLI bridge: bundled exe not found for usage-analysis");
                return null;
            }

            var generation = WorkingDirectoryGeneration;
            var timeoutMs = FirstAttemptTimeoutMs(_hasSucceededOnce);
            Utilities.OutputLogger.Log($"CLI bridge: running {exePath} usage-analysis --json");

            var (exitCode, stdout, stderr) = await RunCliAsync(exePath, "usage-analysis --json", timeoutMs);

            if (exitCode != 0)
            {
                Utilities.OutputLogger.LogWarning($"CLI bridge (usage-analysis): exit code {exitCode}");
                if (!string.IsNullOrWhiteSpace(stderr))
                    Utilities.OutputLogger.LogWarning($"CLI bridge (usage-analysis) stderr: {stderr}");
                return null;
            }

            if (string.IsNullOrWhiteSpace(stdout))
            {
                Utilities.OutputLogger.LogWarning("CLI bridge (usage-analysis): empty stdout");
                return null;
            }

            Utilities.OutputLogger.Log("CLI bridge: usage-analysis data received");
            var usageResult = stdout.Trim();
            if (!TryCacheUsageAnalysis(usageResult, generation))
            {
                // The solution changed while the CLI ran: this result is the previous
                // solution's. Run again in the new folder rather than hand it to the view.
                Utilities.OutputLogger.Log("CLI bridge: solution changed during usage-analysis; running again");
                return await GetUsageAnalysisJsonAsync();
            }
            return usageResult;
        }

        /// <summary>
        /// Runs the CLI <c>diagnostics --json --no-usage</c> command and returns the raw JSON
        /// string: the payload of the shared Diagnostics view. <c>--no-usage</c> leaves out the
        /// tool and skill call stats, which the view does not read and which take a parse of
        /// every session (minutes on a large history, far past this bridge's timeout).
        /// It is not part of <c>all --json</c>, so the
        /// first visit to the view runs the CLI once; later visits within
        /// <see cref="CacheTtl"/> are served from memory.
        /// Returns <c>null</c> when the CLI exe is missing or the command fails.
        /// </summary>
        public static async Task<string?> GetDiagnosticsJsonAsync()
        {
            const string DiagnosticsArguments = "diagnostics --json --no-usage";
            if (_cachedDiagnosticsJson != null && (DateTime.UtcNow - _cachedDiagnosticsAt) < CacheTtl)
            {
                Utilities.OutputLogger.Log("CLI bridge: returning in-memory cached diagnostics data");
                return _cachedDiagnosticsJson;
            }

            var exePath = FindCliExe();
            if (exePath == null)
            {
                Utilities.OutputLogger.LogWarning("CLI bridge: bundled exe not found for diagnostics");
                return null;
            }

            var timeoutMs = FirstAttemptTimeoutMs(_hasSucceededOnce);
            Utilities.OutputLogger.Log($"CLI bridge: running {exePath} {DiagnosticsArguments}");

            var (exitCode, stdout, stderr) = await RunCliAsync(exePath, DiagnosticsArguments, timeoutMs);

            if (exitCode != 0)
            {
                Utilities.OutputLogger.LogWarning($"CLI bridge (diagnostics): exit code {exitCode}");
                if (!string.IsNullOrWhiteSpace(stderr))
                    Utilities.OutputLogger.LogWarning($"CLI bridge (diagnostics) stderr: {stderr}");
                return null;
            }

            if (string.IsNullOrWhiteSpace(stdout))
            {
                Utilities.OutputLogger.LogWarning("CLI bridge (diagnostics): empty stdout");
                return null;
            }

            Utilities.OutputLogger.Log("CLI bridge: diagnostics data received");
            var result = stdout.Trim();
            _cachedDiagnosticsJson = result;
            _cachedDiagnosticsAt   = DateTime.UtcNow;
            return result;
        }

        /// <summary>
        /// Runs the CLI <c>efficiency --json</c> command and returns the raw JSON string, the
        /// payload of the Efficiency webview. It is not part of <c>all --json</c>: it analyzes
        /// about three months of sessions (the view's behaviour window) where <c>all</c> analyzes about
        /// one month, which would slow down every tool-window open.
        /// Returns the in-memory cached value when fresh, and <c>null</c> when the CLI exe is
        /// missing or the command fails.
        /// </summary>
        public static Task<string?> GetEfficiencyJsonAsync()
        {
            lock (_efficiencyLock)
            {
                if (_cachedEfficiencyJson != null && (DateTime.UtcNow - _cachedEfficiencyAt) < CacheTtl)
                {
                    Utilities.OutputLogger.Log("CLI bridge: returning in-memory cached efficiency data");
                    return System.Threading.Tasks.Task.FromResult<string?>(_cachedEfficiencyJson);
                }

                if (_inflightEfficiencyTask != null)
                {
                    Utilities.OutputLogger.Log("CLI bridge: efficiency --json already in flight, reusing existing call");
                    return _inflightEfficiencyTask;
                }

                var task = RunGetEfficiencyJsonAsync();
                _inflightEfficiencyTask = task;
                _ = task.ContinueWith(_ =>
                {
                    lock (_efficiencyLock) { _inflightEfficiencyTask = null; }
                });

                return task;
            }
        }

        private static async Task<string?> RunGetEfficiencyJsonAsync()
        {
            var exePath = FindCliExe();
            if (exePath == null)
            {
                Utilities.OutputLogger.LogWarning("CLI bridge: bundled exe not found for efficiency");
                return null;
            }

            // Its own, longer timeout: this command analyzes more sessions than the others (about
            // three months of them), so even a warm cache can outlast the timeouts they use.
            Utilities.OutputLogger.Log($"CLI bridge: running {exePath} efficiency --json");

            var (exitCode, stdout, stderr) = await RunCliAsync(exePath, "efficiency --json", EfficiencyTimeoutMs);

            if (exitCode != 0)
            {
                Utilities.OutputLogger.LogWarning($"CLI bridge (efficiency): exit code {exitCode}");
                if (!string.IsNullOrWhiteSpace(stderr))
                    Utilities.OutputLogger.LogWarning($"CLI bridge (efficiency) stderr: {stderr}");
                return null;
            }

            var result = stdout.Trim();
            if (!IsJsonObject(result))
            {
                Utilities.OutputLogger.LogWarning("CLI bridge (efficiency): stdout is not a JSON object");
                return null;
            }

            Utilities.OutputLogger.Log("CLI bridge: efficiency data received");
            _cachedEfficiencyJson = result;
            _cachedEfficiencyAt   = DateTime.UtcNow;
            return result;
        }

        /// <summary>
        /// True when <paramref name="text"/> parses as a JSON object. The Efficiency webview
        /// dereferences its payload on first render, so anything else (empty output, an older
        /// CLI's help text, a truncated document) must be treated as "no data".
        /// </summary>
        internal static bool IsJsonObject(string? text)
        {
            if (string.IsNullOrWhiteSpace(text)) { return false; }
            try
            {
                using var doc = JsonDocument.Parse(text!);
                return doc.RootElement.ValueKind == JsonValueKind.Object;
            }
            catch (JsonException)
            {
                return false;
            }
        }

        /// <summary>
        /// Runs the CLI <c>fluency --json</c> command and deserializes the result
        /// into a <see cref="MaturityData"/> instance.
        /// Returns the in-memory cached value (populated by <see cref="GetAllDataAsync"/>) when
        /// available and fresh, falling back to an individual CLI call otherwise.
        /// Returns <c>null</c> when the CLI exe is missing or the command fails.
        /// </summary>
        public static async Task<MaturityData?> GetMaturityAsync()
        {
            // Return from cache if available and fresh
            if (_cachedMaturity != null && (DateTime.UtcNow - _cachedMaturityAt) < CacheTtl)
            {
                Utilities.OutputLogger.Log("CLI bridge: returning in-memory cached maturity data");
                return _cachedMaturity;
            }

            var exePath = FindCliExe();
            if (exePath == null)
            {
                Utilities.OutputLogger.LogWarning("CLI bridge: bundled exe not found for fluency");
                return null;
            }

            Utilities.OutputLogger.Log($"CLI bridge: running {exePath} fluency --json");

            var (exitCode, stdout, stderr) = await RunCliAsync(exePath, "fluency --json", FirstAttemptTimeoutMs(_hasSucceededOnce));

            if (exitCode != 0)
            {
                Utilities.OutputLogger.LogWarning($"CLI bridge (fluency): exit code {exitCode}");
                if (!string.IsNullOrWhiteSpace(stderr))
                {
                    Utilities.OutputLogger.LogWarning($"CLI bridge (fluency) stderr: {stderr}");
                }
                return null;
            }

            if (string.IsNullOrWhiteSpace(stdout))
            {
                Utilities.OutputLogger.LogWarning("CLI bridge (fluency): empty stdout");
                return null;
            }

            try
            {
                var options = new JsonSerializerOptions
                {
                    PropertyNameCaseInsensitive = true,
                };
                var result = JsonSerializer.Deserialize<MaturityData>(stdout, options);
                if (result != null)
                {
                    _cachedMaturity   = result;
                    _cachedMaturityAt = DateTime.UtcNow;
                    Utilities.OutputLogger.Log("CLI bridge: maturity data deserialized successfully");
                }
                return result;
            }
            catch (JsonException ex)
            {
                Utilities.OutputLogger.LogError("CLI bridge (fluency): JSON parse error", ex);
                return null;
            }
        }

        /// <summary>
        /// Runs the CLI <c>work-items --json</c> command and returns the raw JSON string.
        /// Not part of <c>all --json</c>: the Work view is fetched on first visit so the
        /// common start-up path does not pay for its per-session cost and correction analysis.
        /// If a call is already in progress, returns the same Task (no duplicate process).
        /// Returns <c>null</c> when the CLI exe is missing or the command fails.
        /// </summary>
        public static Task<string?> GetWorkItemsJsonAsync()
        {
            lock (_workItemsLock)
            {
                if (_cachedWorkItemsJson != null && (DateTime.UtcNow - _cachedWorkItemsAt) < CacheTtl)
                {
                    Utilities.OutputLogger.Log("CLI bridge: returning in-memory cached work-items data");
                    return Task.FromResult<string?>(_cachedWorkItemsJson);
                }

                if (_inflightWorkItemsTask != null)
                {
                    Utilities.OutputLogger.Log("CLI bridge: work-items --json already in flight, reusing existing call");
                    return _inflightWorkItemsTask;
                }

                var task = RunGetWorkItemsJsonAsync();
                _inflightWorkItemsTask = task;
                _ = task.ContinueWith(_ =>
                {
                    lock (_workItemsLock) { _inflightWorkItemsTask = null; }
                }, System.Threading.Tasks.TaskScheduler.Default);

                return task;
            }
        }

        private static async Task<string?> RunGetWorkItemsJsonAsync()
        {
            var exePath = FindCliExe();
            if (exePath == null)
            {
                Utilities.OutputLogger.LogWarning("CLI bridge: bundled exe not found for work-items");
                return null;
            }

            Utilities.OutputLogger.Log($"CLI bridge: running {exePath} work-items --json (timeout {WorkItemsTimeoutMs / 1000}s)");

            var (exitCode, stdout, stderr) = await RunCliAsync(exePath, "work-items --json", WorkItemsTimeoutMs);

            if (exitCode != 0)
            {
                Utilities.OutputLogger.LogWarning($"CLI bridge (work-items): exit code {exitCode}");
                if (!string.IsNullOrWhiteSpace(stderr))
                    Utilities.OutputLogger.LogWarning($"CLI bridge (work-items) stderr: {stderr}");
                return null;
            }

            if (string.IsNullOrWhiteSpace(stdout))
            {
                Utilities.OutputLogger.LogWarning("CLI bridge (work-items): empty stdout");
                return null;
            }

            var result = stdout.Trim();
            if (!IsUsableWorkItemsJson(result))
            {
                // Not cached: the next request retries, and the last good report is kept.
                Utilities.OutputLogger.LogWarning("CLI bridge (work-items): output is not a work-items report; ignored");
                return null;
            }

            Utilities.OutputLogger.Log("CLI bridge: work-items data received");
            lock (_workItemsLock)
            {
                _cachedWorkItemsJson = result;
                _cachedWorkItemsAt   = DateTime.UtcNow;
            }
            return result;
        }

        /// <summary>Whether <paramref name="rawPayload"/> is a report the Work view can render.</summary>
        internal static bool IsUsableWorkItemsJson(string? rawPayload) => TryGetWorkItemsData(rawPayload, out _);

        /// <summary>
        /// The last <c>work-items --json</c> payload, however old (<c>null</c> before the first
        /// scan), and whether it is still within <see cref="CacheTtl"/>. Never starts the CLI, so
        /// the Work view can open at once with what it has and scan afterwards.
        /// </summary>
        internal static string? GetLastWorkItemsJson(out bool fresh)
        {
            lock (_workItemsLock)
            {
                fresh = _cachedWorkItemsJson != null && (DateTime.UtcNow - _cachedWorkItemsAt) < CacheTtl;
                return _cachedWorkItemsJson;
            }
        }

        /// <summary>
        /// Wraps a <c>work-items --json</c> payload in the Work view's initial-data envelope,
        /// <c>{ data, loading }</c> (<c>InitialWorkItems</c> in
        /// <c>vscode-extension/src/webview/workItems/main.ts</c>). With <paramref name="scanning"/>,
        /// or without a usable payload, the view shows its "scanning" state (over the previous
        /// items when there are any) until the message built by
        /// <see cref="BuildWorkItemsDataMessage"/> arrives, as it does in VS Code.
        /// </summary>
        internal static string BuildWorkItemsInitialJson(string? rawPayload, bool scanning = false)
        {
            return TryGetWorkItemsData(rawPayload, out var data)
                ? "{\"data\":" + data + ",\"loading\":" + (scanning ? "true" : "false") + "}"
                : "{\"data\":null,\"loading\":true}";
        }

        /// <summary>
        /// The host-to-webview message that ends the Work view's scan: <c>{ command: "data", data }</c>,
        /// or <c>{ command: "error" }</c> when the CLI produced nothing usable.
        /// </summary>
        internal static string BuildWorkItemsDataMessage(string? rawPayload)
        {
            return TryGetWorkItemsData(rawPayload, out var data)
                ? "{\"command\":\"data\",\"data\":" + data + "}"
                : "{\"command\":\"error\"}";
        }

        /// <summary>
        /// Validates a <c>work-items --json</c> payload and returns it as compact JSON. The CLI
        /// payload is a superset of the view's <c>WorkItemsViewData</c> (it adds <c>totals</c>), so
        /// it is passed through untouched. Anything that is not an object with an <c>items</c>
        /// array is rejected rather than handed to a view that would throw on it.
        /// </summary>
        private static bool TryGetWorkItemsData(string? rawPayload, out string data)
        {
            data = string.Empty;
            if (string.IsNullOrWhiteSpace(rawPayload)) { return false; }
            try
            {
                using var doc = JsonDocument.Parse(rawPayload!);
                var root = doc.RootElement;
                if (root.ValueKind != JsonValueKind.Object ||
                    !root.TryGetProperty("items", out var items) ||
                    items.ValueKind != JsonValueKind.Array)
                {
                    Utilities.OutputLogger.LogWarning("CLI bridge (work-items): payload has no items array");
                    return false;
                }
                data = root.GetRawText();
                return true;
            }
            catch (JsonException ex)
            {
                Utilities.OutputLogger.LogWarning($"CLI bridge (work-items): JSON parse error: {ex.Message}");
                return false;
            }
        }

        /// <summary>Returns <c>true</c> when the bundled CLI exe is available.</summary>
        public static bool IsAvailable() => FindCliExe() != null;

        // ── Internals ──────────────────────────────────────────────────────────

        /// <summary>Outcome of one CLI process.</summary>
        internal readonly struct ProcessResult
        {
            public ProcessResult(int exitCode, string stdout, string stderr, bool timedOut = false)
            {
                ExitCode = exitCode;
                Stdout   = stdout;
                Stderr   = stderr;
                TimedOut = timedOut;
            }

            public int    ExitCode { get; }
            public string Stdout   { get; }
            public string Stderr   { get; }
            public bool   TimedOut { get; }
        }

        /// <summary>
        /// Test seam: when set, <see cref="FindCliExe"/> uses this path instead of the bundled
        /// <c>cli-bundle/</c> exe (and reports the CLI absent when the file does not exist).
        /// Unit tests point it at a missing file so they never launch the real CLI, which
        /// would scan the developer's session data and outlive the test host.
        /// </summary>
        internal static volatile string? CliExePathOverride;

        /// <summary>
        /// Looks for the CLI exe next to this assembly (inside the VSIX install folder)
        /// under the <c>cli-bundle/</c> subfolder.
        /// </summary>
        private static string? FindCliExe()
        {
            var overridePath = CliExePathOverride;
            if (overridePath != null)
            {
                return File.Exists(overridePath) ? overridePath : null;
            }

            var asmDir = Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location);
            if (asmDir == null) { return null; }

            var candidate = Path.Combine(asmDir, "cli-bundle", ExeName);
            return File.Exists(candidate) ? candidate : null;
        }

        /// <summary>
        /// Time allowed for the first attempt of a command that reads the session history:
        /// <see cref="InitialTimeoutMs"/> until the CLI has answered once, <see cref="TimeoutMs"/> after.
        /// </summary>
        internal static int FirstAttemptTimeoutMs(bool hasSucceededOnce)
            => hasSucceededOnce ? TimeoutMs : InitialTimeoutMs;

        /// <summary>
        /// Runs <paramref name="run"/> with <paramref name="timeoutMs"/> and, when that times out,
        /// once more with at least <see cref="InitialTimeoutMs"/>. The CLI saves its caches while it
        /// runs, so the second attempt continues from most of what the killed one had done.
        /// </summary>
        internal static async Task<ProcessResult> RunWithRetryAsync(
            Func<int, Task<ProcessResult>> run, int timeoutMs)
        {
            var result = await run(timeoutMs);
            if (!result.TimedOut) { return result; }

            var retryMs = Math.Max(timeoutMs, InitialTimeoutMs);
            Utilities.OutputLogger.Log($"CLI bridge: retrying once (timeout {retryMs / 1000}s)");
            return await run(retryMs);
        }

        /// <summary>Runs a CLI command, retrying once after a timeout.</summary>
        private static async Task<(int ExitCode, string Stdout, string Stderr)> RunCliAsync(
            string exePath, string arguments, int timeoutMs)
        {
            var result = await RunWithRetryAsync(ms => RunProcessAsync(exePath, arguments, ms), timeoutMs);
            return (result.ExitCode, result.Stdout, result.Stderr);
        }

        /// <summary>
        /// Starts a process, captures stdout and stderr, and waits up to <paramref name="timeoutMs"/>.
        /// Uses event-based output reading to avoid the classic ReadToEnd/WaitForExit deadlock.
        /// </summary>
        private static Task<ProcessResult> RunProcessAsync(string fileName, string arguments, int timeoutMs)
        {
            return Task.Run(() =>
            {
                var stdoutBuilder = new System.Text.StringBuilder();
                var stderrBuilder = new System.Text.StringBuilder();

                using var proc = new Process();
                proc.StartInfo = new ProcessStartInfo
                {
                    FileName               = fileName,
                    Arguments              = arguments,
                    UseShellExecute        = false,
                    RedirectStandardOutput = true,
                    RedirectStandardError  = true,
                    CreateNoWindow         = true,
                    StandardOutputEncoding = System.Text.Encoding.UTF8,
                    StandardErrorEncoding  = System.Text.Encoding.UTF8,
                };

                var workingDirectory = ResolveWorkingDirectory(_workingDirectory);
                if (workingDirectory != null) { proc.StartInfo.WorkingDirectory = workingDirectory; }

                proc.OutputDataReceived += (_, e) => { if (e.Data != null) stdoutBuilder.AppendLine(e.Data); };
                proc.ErrorDataReceived  += (_, e) => { if (e.Data != null) stderrBuilder.AppendLine(e.Data); };

                proc.Start();
                proc.BeginOutputReadLine();
                proc.BeginErrorReadLine();

                if (!proc.WaitForExit(timeoutMs))
                {
                    try { proc.Kill(); } catch { /* best effort */ }
                    Utilities.OutputLogger.LogWarning($"CLI bridge: process killed after {timeoutMs / 1000}s timeout");
                    return new ProcessResult(-1, string.Empty, "Process timed out", timedOut: true);
                }

                // The timed wait returns when the process exits, which can be before the last
                // OutputDataReceived callback has run. The parameterless overload also waits for
                // the redirected streams to reach end-of-file, so a large single-line JSON
                // document is never read half-delivered.
                proc.WaitForExit();

                return new ProcessResult(proc.ExitCode, stdoutBuilder.ToString(), stderrBuilder.ToString());
            });
        }
    }
}
