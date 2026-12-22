package com.github.rajbos.aiengineeringfluency

/**
 * Builds the HTML document hosted inside the JCEF browser.
 *
 * Direct counterpart of `visualstudio-extension/.../WebBridge/ThemedHtmlBuilder.cs`,
 * but using a JBCefJSQuery for the host bridge instead of WebView2's
 * `window.chrome.webview`. The shim is shimmed (yes) by appending a tiny
 * adapter that exposes `window.chrome.webview.postMessage` so the existing
 * `vscode-shim.js` continues to work without modification.
 *
 * The compiled webview bundle is loaded via `<script src="webview/<view>.js">`.
 * JCEF resolves that URL against the `data:` document origin we serve, so we
 * inline the bundle source rather than relying on a virtual host (simpler than
 * WebView2's `SetVirtualHostNameToFolderMapping`).
 */
object WebviewResources {

    /**
     * Returns a complete HTML document for [view], with the bundle, shim, and
     * host-bridge bootstrap inlined. [hostBridgeInjectFunction] is the JS
     * snippet produced by `JBCefJSQuery.inject("payload")` — calling it sends
     * the value of the `payload` variable to the Kotlin handler.
     */
    fun buildHtml(
        view: String,
        hostBridgeInjectFunction: String,
        initialStatsJson: String? = null,
        // Injectable so unit tests can supply a fake classpath and locale without the IDE.
        locale: java.util.Locale = java.util.Locale.getDefault(),
        loader: (String) -> String? = ::loadResource,
    ): String {
        val shim = loader("/webview/vscode-shim.js")
            ?: "/* vscode-shim.js missing from plugin resources */"
        val bundle = loader("/webview/$view.js")
            ?: "/* webview bundle $view.js missing from plugin resources */"
        val globalKey = viewToGlobalKey(view)

        // Escape JSON for safe inline <script> embedding:
        // "</script>" in a JSON value would prematurely close the tag.
        val safeInitialData = initialStatsJson
            ?.let(::escapeForInlineScript)
            ?: "undefined"

        // The webview bundles localize themselves from `initialData.localization`.
        // Only the VS Code extension used to supply that, so this plugin — which
        // redistributes the very same bundles — rendered their built-in English
        // fallback no matter what language the IDE was running in. The dictionary
        // is staged next to the bundles by esbuild (see the localization sidecar
        // block in vscode-extension/esbuild.js); we pick the one matching the IDE
        // locale and complete the payload rather than rebuilding it in Kotlin.
        //
        // Written as a guarded assignment instead of being merged into the JSON so
        // it is a no-op when there is no initial payload yet, rather than creating
        // an empty object the bundle would mistake for real data.
        val resolvedLocalization = resolveWebviewLocalization(locale, loader)
        val localizationScript = buildLocalizationScript(globalKey, resolvedLocalization?.second)
        val lang = htmlLang(resolvedLocalization?.first)

        // Bridge bootstrap:
        //   * defines window.chrome.webview.postMessage(...) which forwards
        //     to the JBCefJSQuery via the inject() snippet
        //   * provides a no-op addEventListener so the shim's listener
        //     installation doesn't blow up
        // The shim itself listens to 'message' events on the window for the
        // host -> webview direction; pushStatsToWebview() in TokenTrackerPanel
        // dispatches those via window.postMessage().
        val bridgeBootstrap = """
            (function () {
                window.chrome = window.chrome || {};
                window.chrome.webview = window.chrome.webview || {
                    postMessage: function (msg) {
                        try {
                            var payload = (typeof msg === 'string') ? msg : JSON.stringify(msg);
                            $hostBridgeInjectFunction;
                        } catch (e) { console.error('host bridge post failed:', e); }
                    },
                    addEventListener: function () { /* host->webview uses window.postMessage */ }
                };
            })();
        """.trimIndent()

        // Initial stats are an empty object; TokenTrackerPanel.refreshStatsAsync()
        // assigns the real value as soon as the CLI returns.
        // When initial data is provided, hide the loading overlay and show root immediately
        val overlayDisplayStyle = if (initialStatsJson != null) "display: none"
            else "display: flex; flex-direction: column; align-items: center; justify-content: center; min-height: calc(100vh - 32px); padding: 20px; box-sizing: border-box"
        val rootStyle = if (initialStatsJson != null) "" else "display: none"

        // Every inline <script> (bundle included) carries this per-page nonce and the
        // CSP allows no other script, so markup injected into the page cannot run (WV-03).
        val nonce = newNonce()

        return """
            <!DOCTYPE html>
            <html lang="$lang">
            <head>
                <meta charset="UTF-8">
                <meta http-equiv="Content-Security-Policy" content="${panelCsp(nonce)}">
                <style>
                    html, body { margin: 0; padding: 0; height: 100%; background: #1e1e1e; color: #d4d4d4;
                                 font-family: -apple-system, 'Segoe UI', sans-serif; }
                    /* Buttons/sections not supported in JetBrains. Loosely mirrors — but does
                       not exactly match — ThemedHtmlBuilder.cs in the VS extension: each host
                       hides only what its own build doesn't ship, and the two feature sets
                       differ (e.g. JetBrains still hides .beta-footer that VS ships). */
                    /* Efficiency: the Value tab's "Connect GitHub and open Repository PRs" hint needs a
                       GitHub sign-in and the Repository PR loader, which this plugin does not have. */
                    #btn-open-repo-prs,
                    .value-hint,
                    #btn-wrapped,
                    #btn-open-tool-families-settings,
                    .beta-footer,
                    .mcp-discover-btn { display: none !important; }
                    /* Usage view: hide the Repository PRs tab (needs GitHub auth). Workspace Health stays: the
                       plugin passes the open project to the CLI (`--workspace`), which feeds its customization
                       files and tool curation. */
                    .tab-button[data-tab="repos"],
                    #tab-panel-repos { display: none !important; }
                    /* Tool Curation's Open / Change tools / View skill / Manage extension buttons post
                       openFile, openFileFromList, openToolPicker, manageExtension, searchMcpExtensions and
                       openAgentPlugins, which only the VS Code host answers; here they would be dead clicks. */
                    .curation-file-btn { display: none !important; }
                    /* Usage view: the Cloud Agent tab has no data source in JetBrains either */
                    .tab-button[data-tab="agent"],
                    #tab-panel-agent { display: none !important; }
                    /* Fluency Score share section: copy and the social buttons are handled by the host;
                       image/PDF/PPTX export and Share-to-Issue (GitHub auth) are not. */
                    #btn-export-toggle,
                    .export-dropdown-container,
                    #export-dropdown,
                    #btn-share-issue { display: none !important; }
                    /* Diagnostics view: hide what needs the VS Code host or GitHub auth. The whole
                       Settings group (display settings, backend, GitHub sign-in) is VS Code settings;
                       the path analyzer and pricing check run host-side analyses the plugin has no
                       equivalent of; the two resets clear VS Code extension state. */
                    .group-tab[data-group="settings"],
                    .leaf-tabs[data-group="settings"],
                    .tab[data-tab="path-analyzer"],
                    .tab[data-tab="model-usage"],
                    #btn-reset-insights-tab,
                    #btn-reset-discovered-editors,
                    #btn-reset-debug-counters { display: none !important; }
                    #loading-overlay { $overlayDisplayStyle; }
                    #root { $rootStyle; }
                    /* Loading card — mirrors VS Code's getLoadingHtml card design */
                    .loading-card { width: 100%; max-width: 600px; background: var(--vscode-sideBar-background);
                                    border: 1px solid var(--vscode-panel-border); border-radius: 16px;
                                    padding: 24px 28px; box-shadow: 0 8px 32px rgba(0,0,0,0.3); }
                    .loading-header-row { display: flex; justify-content: space-between; align-items: flex-start;
                                         margin-bottom: 16px; gap: 16px; }
                    .loading-badge-label { font-size: 11px; font-weight: 700; letter-spacing: 0.12em;
                                           text-transform: uppercase; color: var(--vscode-textLink-foreground);
                                           margin-bottom: 4px; }
                    .loading-title { font-size: 20px; font-weight: 700; color: var(--vscode-editor-foreground);
                                     margin-bottom: 4px; }
                    .loading-subtitle { font-size: 12px; color: var(--vscode-descriptionForeground);
                                        overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
                    .loading-elapsed { font-size: 28px; font-weight: 800; color: var(--vscode-editor-foreground);
                                       line-height: 1; font-variant-numeric: tabular-nums; flex-shrink: 0; }
                    .loading-progress-wrap { margin-bottom: 16px; }
                    .loading-progress-track { height: 6px; background: var(--vscode-panel-border);
                                              border-radius: 3px; overflow: hidden; }
                    .loading-progress-fill { height: 100%; border-radius: 3px; width: 25%; position: relative;
                                             animation: loading-shimmer 1.8s ease-in-out infinite;
                                             background: linear-gradient(90deg, transparent,
                                               var(--vscode-textLink-foreground),
                                               var(--vscode-terminal-ansiGreen), transparent); }
                    @keyframes loading-shimmer { 0% { margin-left: -30%; } 100% { margin-left: 110%; } }
                    .loading-steps-box { background: var(--vscode-editorWidget-background);
                                         border: 1px solid var(--vscode-panel-border);
                                         border-radius: 10px; padding: 14px 16px; margin-bottom: 14px; }
                    .loading-step { display: flex; align-items: center; gap: 10px; padding: 5px 0;
                                    color: var(--vscode-descriptionForeground); font-size: 13px; transition: color 0.25s; }
                    .loading-step.step-done { color: var(--vscode-terminal-ansiGreen); }
                    .loading-step.step-active { color: var(--vscode-textLink-foreground); font-weight: 600; }
                    .loading-step-ico { width: 18px; text-align: center; flex-shrink: 0; font-style: normal; }
                    .loading-spin-ico { display: inline-block; animation: spin 0.75s linear infinite; }
                    @keyframes spin { to { transform: rotate(360deg); } }
                    .loading-hint { font-size: 12px; color: var(--vscode-descriptionForeground); text-align: center; }
                    .repo-footer { position: fixed; bottom: 0; left: 0; right: 0; padding: 6px 16px;
                                   font-size: 11px; color: #666; text-align: center; background: #1e1e1e;
                                   border-top: 1px solid #333; }
                    .repo-footer a { color: #4daafc; text-decoration: none; }
                    .repo-footer a:hover { text-decoration: underline; }
                </style>
                <style>
                    /* Dark theme values for VS Code CSS variables — all bundles rely on these */
                    :root {
                        --vscode-editor-background: #1e1e1e;
                        --vscode-editor-foreground: #d4d4d4;
                        --vscode-sideBar-background: #252526;
                        --vscode-editorWidget-background: #2d2d30;
                        --vscode-descriptionForeground: #9d9d9d;
                        --vscode-disabledForeground: #808080;
                        --vscode-panel-border: #444444;
                        --vscode-widget-border: #454545;
                        --vscode-button-background: #0e639c;
                        --vscode-button-foreground: #ffffff;
                        --vscode-button-hoverBackground: #1177bb;
                        --vscode-button-secondaryBackground: #3a3d41;
                        --vscode-button-secondaryForeground: #cccccc;
                        --vscode-button-secondaryHoverBackground: #45494e;
                        --vscode-input-background: #3c3c3c;
                        --vscode-input-foreground: #cccccc;
                        --vscode-input-border: #3c3c3c;
                        --vscode-list-hoverBackground: #2a2d2e;
                        --vscode-list-activeSelectionBackground: #094771;
                        --vscode-list-activeSelectionForeground: #ffffff;
                        --vscode-list-inactiveSelectionBackground: #37373d;
                        --vscode-badge-background: #4d5666;
                        --vscode-badge-foreground: #ffffff;
                        --vscode-focusBorder: #007fd4;
                        --vscode-textLink-foreground: #4daafc;
                        --vscode-textLink-activeForeground: #4daafc;
                        --vscode-errorForeground: #f48771;
                        --vscode-editorWarning-foreground: #f5c942;
                        --vscode-terminal-ansiGreen: #89d185;
                        --vscode-contrastBorder: #6fc3df;
                    }
                </style>
                <script nonce="$nonce">$bridgeBootstrap</script>
                <script nonce="$nonce">$shim</script>
                <script nonce="$nonce">window.$globalKey = $safeInitialData;</script>
                <script nonce="$nonce">$localizationScript</script>
            </head>
            <body>
                <div id="loading-overlay">
                    <div class="loading-card">
                        <div class="loading-header-row">
                            <div>
                                <div class="loading-badge-label">&#x1F916; Analyzing Your AI Activity</div>
                                <div class="loading-title">Building Activity Index</div>
                                <div class="loading-subtitle" id="loading-subtitle">Discovering session files&hellip;</div>
                            </div>
                            <div class="loading-elapsed" id="loading-elapsed">0s</div>
                        </div>
                        <div class="loading-progress-wrap">
                            <div class="loading-progress-track">
                                <div class="loading-progress-fill" id="loading-prog-fill"></div>
                            </div>
                        </div>
                        <div class="loading-steps-box">
                            <div class="loading-step step-active" id="ls-discover">
                                <i class="loading-step-ico"><span class="loading-spin-ico">&#x21BB;</span></i>
                                <span>Discovering session files</span>
                            </div>
                            <div class="loading-step" id="ls-parse">
                                <i class="loading-step-ico">&#x25CB;</i>
                                <span>Parsing session logs</span>
                            </div>
                            <div class="loading-step" id="ls-compute">
                                <i class="loading-step-ico">&#x25CB;</i>
                                <span>Computing statistics</span>
                            </div>
                            <div class="loading-step" id="ls-ready">
                                <i class="loading-step-ico">&#x25CB;</i>
                                <span>Ready!</span>
                            </div>
                        </div>
                        <div class="loading-hint">The first run on a large session history can take several minutes.</div>
                    </div>
                </div>
                <script nonce="$nonce">
                (function () {
                    var t0 = Date.now();
                    setInterval(function () {
                        var s = Math.floor((Date.now() - t0) / 1000);
                        var el = document.getElementById('loading-elapsed');
                        if (!el) return;
                        el.textContent = s < 60 ? s + 's' : Math.floor(s / 60) + 'm ' + (s % 60) + 's';
                    }, 1000);
                    function setDone(id) {
                        var el = document.getElementById(id); if (!el) return;
                        el.classList.remove('step-active'); el.classList.add('step-done');
                        var ico = el.querySelector('.loading-step-ico'); if (ico) ico.innerHTML = '&#x2713;';
                    }
                    function setActive(id, text) {
                        var el = document.getElementById(id); if (!el) return;
                        el.classList.remove('step-done'); el.classList.add('step-active');
                        var ico = el.querySelector('.loading-step-ico');
                        if (ico) ico.innerHTML = '<span class="loading-spin-ico">&#x21BB;</span>';
                        var sub = document.getElementById('loading-subtitle');
                        if (sub && text) sub.textContent = text;
                    }
                    setTimeout(function () { setDone('ls-discover'); setActive('ls-parse', 'Parsing session logs\u2026'); }, 3000);
                    setTimeout(function () { setDone('ls-parse'); setActive('ls-compute', 'Computing statistics\u2026'); }, 18000);
                })();
                </script>
                <div id="root"></div>
                <div class="repo-footer">
                    <a href="https://github.com/rajbos/ai-engineering-fluency" target="_blank">AI Engineering Fluency</a>
                    &nbsp;&middot;&nbsp; Questions or issues?
                    <a href="https://github.com/rajbos/ai-engineering-fluency/issues" target="_blank">Open an issue</a>
                </div>
                <script nonce="$nonce">$bundle</script>
                ${buildJbHideScript(view, nonce)}
            </body>
            </html>
        """.trimIndent()
    }

    /**
     * Returns a small error page rendered in the JCEF browser when the CLI
     * fails. Mirrors `ThemedHtmlBuilder.BuildErrorHtml`.
     */
    fun buildErrorHtml(message: String): String {
        val safe = message.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
        return """
            <!DOCTYPE html>
            <html><head><meta charset="UTF-8">
            <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
            <style>
                body { background: #1e1e1e; color: #d4d4d4; font-family: -apple-system, 'Segoe UI', sans-serif;
                       display: flex; flex-direction: column; align-items: center; justify-content: center;
                       height: 100vh; margin: 0; padding: 24px; box-sizing: border-box; text-align: center; }
                .icon { font-size: 32px; }
                .title { font-size: 15px; font-weight: 600; margin: 8px 0; }
                .detail { font-size: 12px; color: #999; max-width: 480px; white-space: pre-wrap; word-break: break-word; text-align: center;}
                .repo-link { margin-top: 16px; font-size: 12px; }
                .repo-link a { color: #4daafc; text-decoration: none; }
                .repo-link a:hover { text-decoration: underline; }
            </style></head>
            <body>
                <div class="icon">&#x26A0;</div>
                <div class="title">Error loading Copilot usage data</div>
                <div class="detail">$safe</div>
                <div class="repo-link">
                    Something unexpected? <a href="https://github.com/rajbos/ai-engineering-fluency/issues" target="_blank">Report an issue</a>
                </div>
            </body></html>
        """.trimIndent()
    }

    /**
     * The panel's Content-Security-Policy: scripts only with [nonce], no other
     * script source, and nothing fetched beyond images and fonts. Mirrors
     * `buildCspMeta` in vscode-extension/src/utils/webviewUtils.ts; JCEF serves
     * everything inline, so there is no extension origin to allow.
     */
    internal fun panelCsp(nonce: String): String =
        "default-src 'none'; img-src https: data:; style-src 'unsafe-inline'; " +
            "font-src https: data:; script-src 'nonce-$nonce';"

    /** A fresh CSP nonce: 16 bytes from [java.security.SecureRandom], base64-encoded. */
    internal fun newNonce(): String {
        val bytes = ByteArray(16)
        java.security.SecureRandom().nextBytes(bytes)
        return java.util.Base64.getEncoder().encodeToString(bytes)
    }

    fun viewToGlobalKey(view: String): String = when (view) {
        "details" -> "__INITIAL_DETAILS__"
        "chart" -> "__INITIAL_CHART__"
        "usage" -> "__INITIAL_USAGE__"
        "diagnostics" -> "__INITIAL_DIAGNOSTICS__"
        "environmental" -> "__INITIAL_ENVIRONMENTAL__"
        "maturity" -> "__INITIAL_MATURITY__"
        "fluency-level-viewer" -> "__INITIAL_FLUENCY_LEVEL_DATA__"
        "work-items" -> "__INITIAL_WORK_ITEMS__"
        "efficiency" -> "__INITIAL_EFFICIENCY__"
        else -> "__INITIAL_DETAILS__"
    }

    /**
     * The Work view reads `{ data, loading }` from its global rather than the bare payload, and
     * `work-items --json` is a superset of its `WorkItemsViewData` (the extra `totals` is ignored),
     * so the CLI output goes in under `data` untouched.
     */
    fun workItemsInitialJson(cliJson: String): String = "{\"data\":${cliJson.trim()},\"loading\":false}"

    /**
     * Shapes the CLI payload for [view] into the global its bundle reads at bootstrap. Every path
     * that embeds a view's JSON (first load, retry, startup prefetch) goes through this, so a view
     * whose bundle expects a wrapper (Work) never receives the bare report.
     */
    fun initialJsonForView(view: String, cliJson: String): String =
        if (view == "work-items") workItemsInitialJson(cliJson) else cliJson

    /**
     * The message the Work view listens for when the host pushes a refreshed report (or a
     * failure: `{ command: 'error' }`), as the JSON string `window.postMessage` is given.
     */
    fun workItemsDataMessage(cliJson: String?): String =
        if (cliJson == null) "{\"command\":\"error\"}" else "{\"command\":\"data\",\"data\":${cliJson.trim()}}"

    /**
     * The webview string dictionary for the IDE's display language, as raw JSON.
     *
     * Tries the exact tag first, then falls back to the shipped Simplified
     * Chinese bundle for any Simplified locale, then English.
     *
     * The exact-tag-then-bare-language lookup this replaced sent `zh-Hans` and
     * `zh-Hans-CN` to English even though a `zh-cn` sidecar ships, because
     * neither is a prefix of it (raised in review on #2138). Script is what
     * decides, not region: `zh-SG` is Simplified and should get the bundle,
     * while `zh-TW`, `zh-HK` and `zh-MO` are Traditional and must not — serving
     * Traditional readers Simplified text is worse than serving them English.
     *
     * Mirrors `resolveLocaleId()` in vscode-extension/src/l10nCore.ts, which
     * gets the same answer via `Intl.Locale.maximize()`. The JVM has no
     * equivalent in `java.util.Locale`, so the rule is spelled out here rather
     * than pulling ICU onto the classpath for one comparison.
     *
     * Returning English on a miss is deliberate: every locale file is complete
     * (esbuild fills untranslated keys with their English text), so a partially
     * populated dictionary can never reach a bundle.
     */
    internal fun loadWebviewLocalization(
        ideLocale: java.util.Locale = java.util.Locale.getDefault(),
        loader: (String) -> String? = ::loadResource,
    ): String? = resolveWebviewLocalization(ideLocale, loader)?.second

    /**
     * The sidecar locale id that [loadWebviewLocalization] resolves to, paired with its
     * JSON, or null when no sidecar ships. The id is what the document's `lang`
     * attribute must declare: labelling zh-cn text as `en` makes screen readers use
     * English pronunciation rules.
     */
    internal fun resolveWebviewLocalization(
        ideLocale: java.util.Locale,
        loader: (String) -> String?,
    ): Pair<String, String>? {
        fun load(id: String) = loader("/webview/localization.$id.json")?.let { id to it.trim() }
        load(ideLocale.toLanguageTag().lowercase())?.let { return it }
        if (isSimplifiedChinese(ideLocale)) {
            load("zh-cn")?.let { return it }
        }
        return load("en")
    }

    /** HTML-escaped value for `<html lang>`: the resolved sidecar locale, else English. */
    internal fun htmlLang(resolvedLocale: String?): String =
        (resolvedLocale ?: "en")
            .replace("&", "&amp;").replace("\"", "&quot;").replace("<", "&lt;").replace(">", "&gt;")

    /**
     * Makes JSON safe to embed in an inline `<script>`. Every `<` and `>` becomes a
     * `<`/`>` escape, which JSON and JavaScript both read back as the same
     * character inside a string. Escaping only a lowercase `</` is not enough: HTML
     * end-tag matching is case-insensitive (`</SCRIPT>`), and `<!--` can also change
     * how the parser treats the script. Mirrors the Visual Studio host.
     */
    internal fun escapeForInlineScript(json: String): String =
        json.replace("<", "\\u003c").replace(">", "\\u003e")

    /**
     * The inline script that attaches [dictionary] to the `window.[globalKey]` payload,
     * or a comment placeholder when the sidecar was missing (an unlocalized panel
     * beats a broken one).
     */
    internal fun buildLocalizationScript(globalKey: String, dictionary: String?): String =
        dictionary
            ?.let {
                """
                (function () {
                    var data = window.$globalKey;
                    if (data && typeof data === 'object') { data.localization = ${escapeForInlineScript(it)}; }
                })();
                """.trimIndent()
            }
            ?: "/* webview localization dictionary missing from plugin resources */"

    /**
     * True for Chinese locales written in Simplified script.
     *
     * An explicit `Hans`/`Hant` script wins. With no script, the region decides:
     * Taiwan, Hong Kong and Macau are Traditional, everything else Simplified —
     * which is also what `Intl.Locale.maximize()` concludes.
     */
    private fun isSimplifiedChinese(locale: java.util.Locale): Boolean {
        if (!locale.language.equals("zh", ignoreCase = true)) { return false }
        return when {
            locale.script.equals("Hans", ignoreCase = true) -> true
            locale.script.equals("Hant", ignoreCase = true) -> false
            else -> locale.country.uppercase() !in setOf("TW", "HK", "MO")
        }
    }

    private fun loadResource(path: String): String? =
        WebviewResources::class.java.getResourceAsStream(path)?.bufferedReader()?.use { it.readText() }

    /**
     * Returns the raw JSON array contents of the Scoring Guide rubric
     * (`fluencyLevelData.json`, staged next to the webview bundles by
     * `prepareBundledAssets`), or null when it is missing or not a JSON array.
     * The rubric is static reference data — the same file the fluency scores
     * are calculated against — so callers combine it with `backendConfigured`
     * from cached CLI stats rather than fetching it from the CLI.
     */
    fun loadFluencyLevelRubric(): String? {
        val raw = loadResource("/webview/fluencyLevelData.json")?.trim() ?: return null
        return raw.takeIf { it.startsWith("[") && it.endsWith("]") }
    }

    /**
     * Returns a view-specific JS block injected after the bundle, mirroring
     * `ThemedHtmlBuilder.BuildVsHideScript` in the Visual Studio extension.
     */
    private fun buildJbHideScript(view: String, nonce: String): String = when (view) {
        "usage" -> """
            <script nonce="$nonce">
            (function () {
              function hideUnsupportedSections() {
                // Repository hygiene analysis and the missed-potential report need host-side scans the
                // plugin does not run (the buttons would post messages nothing answers).
                document.querySelectorAll('.repo-hygiene-section').forEach(function(el) { el.style.display = 'none'; });
                document.querySelectorAll('div').forEach(function(el) {
                  var firstChild = el.firstElementChild;
                  if (!firstChild) { return; }
                  var headingText = firstChild.textContent || '';
                  if ((headingText.includes('No other AI tool configs missing') || headingText.includes('Missed Potential: Non-Copilot')) &&
                      el.style && el.parentElement) { el.style.display = 'none'; }
                });
              }
              var observer = new MutationObserver(function() { hideUnsupportedSections(); });
              observer.observe(document.body, { childList: true, subtree: true });
              hideUnsupportedSections();
            })();
            </script>
        """.trimIndent()

        "maturity" -> """
            <script nonce="$nonce">
            (function () {
              var GITHUB_MCP_DOCS = 'https://docs.github.com/en/copilot/customizing-copilot/using-model-context-protocol-with-github-copilot';
              function fixMcpLinks() {
                document.querySelectorAll('a').forEach(function(a) {
                  var href = a.getAttribute('href') || '';
                  var text = a.textContent || '';
                  if (href.indexOf('code.visualstudio.com') !== -1 && href.indexOf('mcp') !== -1) {
                    a.setAttribute('href', GITHUB_MCP_DOCS);
                    a.setAttribute('target', '_blank');
                  }
                  if (text.indexOf('VS Code MCP registry') !== -1) {
                    a.textContent = text.replace('VS Code MCP registry', 'GitHub Copilot MCP docs');
                  }
                });
              }
              var observer = new MutationObserver(function() { fixMcpLinks(); });
              observer.observe(document.body, { childList: true, subtree: true });
              fixMcpLinks();
            })();
            </script>
        """.trimIndent()

        // The Work view has no nav row of its own (VS Code reaches it from the command palette),
        // so give the single-panel host a way back.
        "work-items" -> """
            <script nonce="$nonce">
            (function () {
              var bar = document.createElement('div');
              // In normal flow above the content, so it never overlaps the view's own Refresh button.
              bar.style.cssText = 'text-align:right;padding:6px 12px 0;';
              var back = document.createElement('button');
              back.id = 'btn-back-to-details';
              back.textContent = '\u2190 Overview';
              back.style.cssText = 'padding:4px 10px;background:#3a3d41;color:#ccc;border:1px solid #555;border-radius:4px;cursor:pointer;font-size:12px';
              back.addEventListener('click', function () {
                if (window.chrome && window.chrome.webview) { window.chrome.webview.postMessage({ command: 'showDetails' }); }
              });
              bar.appendChild(back);
              document.body.insertBefore(bar, document.body.firstChild);
            })();
            </script>
        """.trimIndent()

        else -> ""
    }
}
