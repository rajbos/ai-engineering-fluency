package com.github.rajbos.aiengineeringfluency

import com.intellij.ide.BrowserUtil
import com.intellij.openapi.Disposable
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.diagnostic.thisLogger
import com.intellij.openapi.ide.CopyPasteManager
import com.intellij.openapi.project.Project
import com.intellij.ui.jcef.JBCefBrowser
import com.intellij.ui.jcef.JBCefBrowserBase
import com.intellij.ui.jcef.JBCefJSQuery
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import java.awt.datatransfer.DataFlavor
import java.awt.datatransfer.StringSelection
import java.awt.datatransfer.Transferable
import java.awt.image.BufferedImage
import javax.swing.JComponent

/**
 * Methodology links the environmental view may ask to open, by id. Mirrors
 * `ENVIRONMENTAL_METHODOLOGY_SOURCES` in `src/environmentalImpact.ts`;
 * `environmentalImpact.test.ts` fails if the two drift apart.
 */
/** The Work view's id: the `work-items.js` bundle and the `work-items` CLI command. */
private const val WORK_ITEMS_VIEW = "work-items"

private val ENVIRONMENTAL_METHODOLOGY_SOURCES = mapOf(
    "paper" to "https://arxiv.org/abs/2505.09598",
    "neuland" to "https://github.com/neuland/tokendashboard-backend/blob/main/docs/co2-methodology.md",
)

/**
 * Hosts a single JCEF browser that renders one of the compiled webview bundles
 * shipped inside the plugin (`/webview/{view}.js`).
 *
 * Bridge model:
 *   webview JS  --(window.chrome.webview.postMessage / acquireVsCodeApi)-->  Kotlin
 *   Kotlin      --(executeJavaScript: window.postMessage(...))-->            webview JS
 *
 * This is intentionally identical to the WebView2 model used by the Visual
 * Studio extension so the same `vscode-shim.js` works without modification.
 *
 * The browser starts up showing the "details" view; future iterations will
 * surface a view picker matching the VS Code/VS extensions.
 */
class TokenTrackerPanel(
    private val project: Project,
    initialView: String = "details",
) : Disposable {

    private val log = thisLogger()

    /**
     * This panel's project folder, passed to every workspace-dependent CLI call so the Usage
     * view's Workspace Health and tool curation describe this project. Per panel, never global:
     * several projects can be open at once, each with its own panel, over one shared [CliBridge].
     */
    private val workspaceFolders: List<String> = listOfNotNull(project.basePath?.takeIf { it.isNotBlank() })
    private val browser: JBCefBrowser = JBCefBrowser()
    @Volatile private var initialLoadDone = false

    /** Bumped by every Work view load or refresh (EDT only); a completion from an older one is discarded. */
    private var workItemsGeneration = 0
    @Volatile private var currentView: String = initialView
    /** Bumped on every navigation to another view (EDT only); background loads drop stale results and failures. */
    private val viewGeneration = ViewGeneration()
    @Volatile private var currentChartPeriod: String = "day"

    /**
     * `JBCefJSQuery` is the JCEF-side equivalent of WebView2's
     * `WebMessageReceived` handler. We expose it to JS as the function
     * `window.__jbCefHostPost(payloadString)` via vscode-shim.js (see
     * the small bootstrap snippet appended to the shim below).
     */
    private val hostBridge: JBCefJSQuery = JBCefJSQuery.create(browser as JBCefBrowserBase)

    val component: JComponent get() = browser.component

    /** Opens [view] (one of the bundled webview ids, e.g. `work-items`); the tool window's title actions use this. */
    fun openView(view: String) = navigateToView(view)

    init {
        hostBridge.addHandler { rawMessage ->
            handleWebviewMessage(rawMessage)
            null
        }

        // Show spinner immediately, then kick off a background prefetch of ALL
        // CLI data (all --json + fluency --json in parallel). Once both are cached,
        // load the initial view with data pre-embedded — no second load needed.
        initialLoadDone = true // prevent onLoadEnd from triggering a redundant fetch
        browser.loadHTML(WebviewResources.buildHtml(currentView, hostBridgeInjectFunction = hostBridge.inject("payload")))
        prefetchAndLoadView(currentView)
    }

    /**
     * Loads [view] on a background thread (prefetching the shared CLI data first when it is not
     * cached) and shows it with the payload that thread fetched. The payload travels to the UI
     * callback by value, never through the cache: the cache is bounded and can evict between the
     * pooled thread and the EDT, and the EDT must never run the CLI (see [CliBridge.fetchRaw]).
     *
     * [onSuccess] is invoked on the EDT after a successful fetch, before loading the view.
     * [onFailure] is invoked on the EDT after a failed fetch, before showing the error.
     * Use these for cleanup such as persisting or resetting a timeout override.
     */
    private fun prefetchAndLoadView(
        view: String,
        onSuccess: (() -> Unit)? = null,
        onFailure: (() -> Unit)? = null,
    ) {
        val token = viewGeneration.token()
        ApplicationManager.getApplication().executeOnPooledThread {
            val result = runCatching {
                // Views with a CLI command of their own (Efficiency, Diagnostics) skip the shared
                // all/fluency prefetch: it would spend its own timeout first, and fail them with it.
                if (CliTimeouts.needsSharedPrefetch(view) && !CliBridge.isPrefetched(workspaceFolders)) {
                    CliBridge.prefetchAll(workspaceFolders)
                }
                // The user may have navigated while the CLI ran: show whichever view is current now.
                val target = currentView
                target to fetchViewJson(target)
            }
            ApplicationManager.getApplication().invokeLater {
                result.fold(
                    onSuccess = { (target, viewJson) ->
                        onSuccess?.invoke()
                        // A slow fetch (Efficiency) may finish after the user moved on: that
                        // navigation loaded its own view, so drop this stale result.
                        if (target == currentView) showView(target, viewJson)
                    },
                    onFailure = { err ->
                        onFailure?.invoke()
                        log.warn("CLI prefetch failed", err)
                        // A slow load that fails after the user moved on must not put its error
                        // over the view they went to.
                        if (viewGeneration.isCurrent(token)) showError(err.message ?: "Unknown error fetching stats")
                    },
                )
            }
        }
    }

    /**
     * The JSON [view] starts from, taken from the cache only (no CLI call, safe on the EDT);
     * null when the cache does not hold it (cold, or evicted).
     */
    private fun cachedViewJson(view: String): String? {
        if (view == "fluency-level-viewer") { return buildFluencyLevelJson() }
        val json = CliBridge.peekStats(view, workspaceFolders) ?: return null
        val jsonKey = CliBridge.viewToAllJsonKey(view)
        return if (jsonKey != null) extractJsonKey(json, jsonKey) else json
    }

    /**
     * The JSON [view] starts from, running the CLI when the cache does not hold it. Background
     * threads only: [CliBridge.fetchRaw] refuses to run on the EDT.
     */
    private fun fetchViewJson(view: String): String {
        if (view == "fluency-level-viewer") { return buildFluencyLevelJson() }
        val json = CliBridge.fetchStats(view, workspaceFolders)
        val jsonKey = CliBridge.viewToAllJsonKey(view)
        return if (jsonKey != null) extractJsonKey(json, jsonKey) else json
    }

    /** Renders [view] with [viewJson] pre-embedded. EDT; does no CLI work. */
    private fun showView(view: String, viewJson: String) {
        val result = runCatching {
            var initialJson = viewJson
            // For the chart view, inject the stored period preference so the chart
            // opens on the last-selected period rather than defaulting to "day"
            if (view == "chart" && currentChartPeriod != "day") {
                val trimmed = initialJson.trimEnd()
                if (trimmed.endsWith("}")) {
                    initialJson = trimmed.dropLast(1) + ",\"initialPeriod\":\"${currentChartPeriod}\"}"
                }
            }
            // The Work bundle reads { data, loading }; wrap here so every load path agrees.
            WebviewResources.initialJsonForView(view, if (view == WORK_ITEMS_VIEW) initialJson else injectSettings(initialJson))
        }
        result.fold(
            onSuccess = { initialJson ->
                browser.loadHTML(
                    WebviewResources.buildHtml(
                        view,
                        hostBridgeInjectFunction = hostBridge.inject("payload"),
                        initialStatsJson = initialJson,
                    )
                )
            },
            onFailure = { err ->
                log.warn("Failed to show view $view", err)
                showError(err.message ?: "Unknown error")
            },
        )
    }

    /**
     * Shows [view] from the cache when it holds it; otherwise (cold or evicted) shows the spinner
     * and fetches on a background thread. Never runs the CLI on the calling (EDT) thread.
     */
    private fun loadViewFromCache(view: String) {
        if (view == WORK_ITEMS_VIEW) {
            loadWorkItemsView() // its own CLI command, never cached: keep the scan off the EDT
            return
        }
        when (val plan = ViewLoadPlan.of(cachedViewJson(view))) {
            is ViewLoadPlan.UsePayload -> showView(view, plan.json)
            ViewLoadPlan.FetchOffEdt -> {
                browser.loadHTML(WebviewResources.buildHtml(view, hostBridgeInjectFunction = hostBridge.inject("payload")))
                prefetchAndLoadView(view)
            }
        }
    }

    /**
     * Triggers a CLI run on a background thread and pushes the result into the
     * webview when complete. Invalidates the cache first so fresh data is fetched.
     * Errors are surfaced as an inline error overlay.
     */
    private fun refreshStatsAsync() {
        if (currentView == WORK_ITEMS_VIEW) {
            refreshWorkItemsAsync()
            return
        }
        CliBridge.invalidateCache()
        val view = currentView
        val token = viewGeneration.token()
        ApplicationManager.getApplication().executeOnPooledThread {
            val result = runCatching {
                CliBridge.prefetchAll(workspaceFolders)
                fetchViewJson(view)
            }
            ApplicationManager.getApplication().invokeLater {
                // The user moved to another view while the refresh ran: its data (or its error)
                // belongs to the view they left, so neither may land in the current page.
                if (!viewGeneration.isCurrent(token)) {
                    log.info("Dropping a refresh of '$view': the user navigated away while it ran")
                    return@invokeLater
                }
                result.fold(
                    onSuccess = { json -> pushStatsToWebview(json) },
                    onFailure = { err ->
                        log.warn("CLI refresh failed", err)
                        showError(err.message ?: "Unknown error fetching stats")
                    },
                )
            }
        }
    }

    private fun pushStatsToWebview(statsJson: String) {
        val view = currentView
        log.info("Pushing stats to webview: ${statsJson.length} chars, globalKey=${WebviewResources.viewToGlobalKey(view)}")
        val globalKey = WebviewResources.viewToGlobalKey(view)
        // statsJson is already the extracted view sub-object (done by refreshStatsAsync before calling here)
        val statsJsonWithSettings = injectSettings(statsJson)
        val escapedJson = statsJsonWithSettings
            .replace("\\", "\\\\")
            .replace("'", "\\'")
            .replace("\n", "\\n")
            .replace("\r", "\\r")
        val js = """
            (function() {
                try {
                    var data = JSON.parse('$escapedJson');
                    window.$globalKey = data;
                    // Hide loading overlay, show the data root
                    var overlay = document.getElementById('loading-overlay');
                    if (overlay) overlay.style.display = 'none';
                    var root = document.getElementById('root');
                    if (root) root.style.display = 'block';
                    window.dispatchEvent(new MessageEvent('message', {
                        data: { command: '${viewToUpdateCommand(view)}', data: data }
                    }));
                } catch (e) {
                    var overlay = document.getElementById('loading-overlay');
                    if (overlay) overlay.style.display = 'none';
                    var root = document.getElementById('root');
                    if (root) { root.style.display = 'block'; root.textContent = 'JS Error: ' + e.message; }
                }
            })();
        """.trimIndent()
        log.info("Executing JS update for view=$view (${js.length} chars)")
        browser.cefBrowser.executeJavaScript(js, browser.cefBrowser.url, 0)
    }

    /**
     * Shows the Work view: a spinner page now, then the page again with the `work-items --json`
     * report embedded once the CLI returns. The scan runs on a pooled thread and the payload is
     * handed to the UI by value; only the page loads happen on the EDT. `work-items` takes no
     * `--workspace`, so no project folders are passed.
     */
    private fun loadWorkItemsView() {
        val generation = ++workItemsGeneration
        browser.loadHTML(WebviewResources.buildHtml(WORK_ITEMS_VIEW, hostBridgeInjectFunction = hostBridge.inject("payload")))
        ApplicationManager.getApplication().executeOnPooledThread {
            val result = runCatching { CliBridge.fetchStats(WORK_ITEMS_VIEW, emptyList()) }
            ApplicationManager.getApplication().invokeLater {
                // Superseded (reopened or refreshed since) or navigated away: drop this result.
                if (generation != workItemsGeneration || currentView != WORK_ITEMS_VIEW) return@invokeLater
                result.fold(
                    onSuccess = { json -> showView(WORK_ITEMS_VIEW, json) },
                    onFailure = { err ->
                        log.warn("Failed to load the Work view", err)
                        showError(err.message ?: "Unknown error fetching work items")
                    },
                )
            }
        }
    }

    /** Refresh inside the Work view: re-run the CLI, then push `data` (or `error`) into the page. */
    private fun refreshWorkItemsAsync() {
        val generation = ++workItemsGeneration
        ApplicationManager.getApplication().executeOnPooledThread {
            val result = runCatching { CliBridge.fetchStats(WORK_ITEMS_VIEW, emptyList()) }
            ApplicationManager.getApplication().invokeLater {
                if (generation != workItemsGeneration || currentView != WORK_ITEMS_VIEW) return@invokeLater
                result.onFailure { log.warn("Work view refresh failed", it) }
                dispatchToWebview(WebviewResources.workItemsDataMessage(result.getOrNull()))
            }
        }
    }

    /** Delivers a JSON message to the page as a window `message` event, like the other views' live updates. */
    private fun dispatchToWebview(messageJson: String) {
        // Restore the data root first: a failed initial load leaves the error overlay up and the root hidden.
        val escaped = messageJson
            .replace("\\", "\\\\")
            .replace("'", "\\'")
            .replace("\n", "\\n")
            .replace("\r", "\\r")
        browser.cefBrowser.executeJavaScript(
            "var o = document.getElementById('loading-overlay'); if (o) o.style.display = 'none';" +
                "var r = document.getElementById('root'); if (r) r.style.display = 'block';" +
                "window.dispatchEvent(new MessageEvent('message', { data: JSON.parse('$escaped') }));",
            browser.cefBrowser.url,
            0,
        )
    }

    private fun showError(message: String) {
        val isTimeout = message.contains("timed out", ignoreCase = true)
        val safe = message
            .replace("\\", "\\\\")
            .replace("'", "\\'")
            .replace("\n", "\\n")
            .replace("\r", "\\r")

        // When the error is a timeout, define a JS helper for the retry buttons and
        // render the buttons themselves inline in the overlay.
        val retrySetup = if (isTimeout) """
            window.__retryLoad = function(ext) {
                window.chrome.webview.postMessage(JSON.stringify(
                    ext ? {command:'retryWithExtendedTimeout'} : {command:'retry'}
                ));
            };
        """.trimIndent() else ""

        // Produces a JS string fragment ending with ' +' so it can be concatenated
        // into the innerHTML assignment below; empty when not a timeout.
        val waitLongerLabel = CliTimeouts.extendedRetryLabel(currentView)
        val retryBlock = if (isTimeout) """
            '<div style="margin-top:12px;display:flex;gap:8px;justify-content:center">' +
            '<button onclick="__retryLoad(false)" style="padding:6px 14px;background:#0e639c;color:#fff;border:none;border-radius:4px;cursor:pointer;font-size:12px">Retry</button>' +
            '<button onclick="__retryLoad(true)" style="padding:6px 14px;background:#3a3d41;color:#ccc;border:1px solid #555;border-radius:4px;cursor:pointer;font-size:12px">$waitLongerLabel</button>' +
            '</div>' +
        """.trimIndent() else ""

        val js = """
            (function() {
                $retrySetup
                var overlay = document.getElementById('loading-overlay');
                if (overlay) {
                    overlay.innerHTML =
                        '<div style="width:100%;max-width:600px;background:var(--vscode-sideBar-background);border:1px solid var(--vscode-panel-border);border-radius:16px;padding:24px 28px;box-shadow:0 8px 32px rgba(0,0,0,0.3);text-align:center">' +
                            '<div style="font-size:32px;margin-bottom:8px">&#x26A0;</div>' +
                            '<div style="font-size:15px;font-weight:600;margin-bottom:8px">Error loading Copilot usage data</div>' +
                            '<div style="font-size:12px;color:#999;max-width:480px;margin:0 auto;white-space:pre-wrap;word-break:break-word;text-align:center">' +
                                '$safe' +
                            '</div>' +
                            $retryBlock
                            '<div style="margin-top:16px;font-size:12px">' +
                                'Something unexpected? <a href="https://github.com/rajbos/ai-engineering-fluency/issues" target="_blank" style="color:#4daafc;text-decoration:none">Report an issue</a>' +
                            '</div>' +
                        '</div>';
                }
            })();
        """.trimIndent()
        browser.cefBrowser.executeJavaScript(js, browser.cefBrowser.url, 0)
    }

    /**
     * Handles messages posted by the webview via the shim.
     * Mirrors the VS extension's `OnWebMessageReceived` switch.
     */
    private fun handleWebviewMessage(rawMessage: String) {
        log.info("webview -> host: $rawMessage")
        try {
            // Messages arrive as JSON strings: {"command":"showChart"} etc.
            // Use simple regex extraction to avoid external JSON library dependency.
            val command = """"command"\s*:\s*"([^"]+)"""".toRegex()
                .find(rawMessage)?.groupValues?.get(1) ?: return

            when (command) {
                // Views without a live-update listener (diagnostics, efficiency) are reloaded instead of pushed to.
                "refresh" -> if (viewHasMessageListener(currentView)) refreshStatsAsync() else reloadCurrentViewFresh()

                "retry" -> {
                    // Reload the spinner page and re-run the prefetch with the default timeout.
                    CliBridge.invalidateCache()
                    browser.loadHTML(WebviewResources.buildHtml(currentView, hostBridgeInjectFunction = hostBridge.inject("payload")))
                    prefetchAndLoadView(currentView)
                }

                "retryWithExtendedTimeout" -> {
                    // Raise the timeout for the next fetch (20 min; Efficiency gets its own longer one,
                    // see CliTimeouts.efficiencySeconds). If it succeeds, persist it as the new default.
                    CliBridge.timeoutSeconds = CliTimeouts.EXTENDED_SECONDS
                    CliBridge.invalidateCache()
                    browser.loadHTML(WebviewResources.buildHtml(currentView, hostBridgeInjectFunction = hostBridge.inject("payload")))
                    prefetchAndLoadView(
                        currentView,
                        onSuccess = { CliBridge.setPersistentTimeout(CliTimeouts.EXTENDED_SECONDS) },
                        onFailure = { CliBridge.resetTimeout() }
                    )
                }

                "showDetails" -> navigateToView("details")
                "showChart" -> navigateToView("chart")
                "showUsageAnalysis" -> navigateToView("usage")
                "showEnvironmental" -> navigateToView("environmental")
                "showMaturity" -> navigateToView("maturity")
                "showFluencyLevelViewer" -> navigateToView("fluency-level-viewer")
                "showDiagnostics" -> navigateToView("diagnostics")
                "showEfficiency" -> navigateToView("efficiency")
                // Efficiency's TTFT analysis, Repository PRs link and tab telemetry have no JetBrains
                // equivalent (the CLI payload sets ttftAvailable=false); acknowledge so they are not "unknown".
                "efficiencyWebviewReady", "viewTabOpened", "analyzeTtft", "showUsageAnalysisRepoPrs" -> Unit
                "showWorkItems" -> navigateToView(WORK_ITEMS_VIEW)
                // The Work view announces itself once rendered; its data is already embedded.
                "ready" -> Unit
                "showDashboard" -> navigateToView("details") // not supported yet

                // Fluency Score share section (maturity view). Platform and destination are
                // looked up in FluencyShare; the webview never supplies a URL.
                "copyText" -> copyToClipboard(parseMessage(rawMessage)?.stringField("text"))
                "shareToSocial" -> {
                    val msg = parseMessage(rawMessage)
                    shareToSocial(msg?.stringField("platform"), msg?.stringField("dataUrl"))
                }
                "shareToSocialFailed" -> log.warn("Share card could not be rendered by the webview")

                // Diagnostics view actions the plugin can serve.
                "copyReport" -> copyToClipboard(diagnosticsReport())
                "openIssue" -> BrowserUtil.browse(NEW_ISSUE_URL)
                "clearCache" -> reloadCurrentViewFresh()

                // Messages the shared bundles post that have no meaning in this host: readiness
                // and telemetry handshakes, VS Code-only panel navigation, and VS Code state
                // (debug flags, dismissed insights, discovered editors) the plugin does not keep.
                // Intentionally ignored rather than reported as unknown.
                "viewTabOpened", "revealSurface", "surfaceRevealHandled", "surfaceNavReady",
                "extensionPointAction", "queryStatsLoading", "usageWebviewReady", "usageWebviewTrace",
                "setDebugFlag", "setDebugCounter", "resetDebugCounters", "resetInsightsState",
                "resetDiscoveredEditors", "reportNewEditorPath", "revealPath", "openSessionFile",
                "openFormattedJsonlFile", "openWhatsNewFeature", "openViewIndexEntry",
                "showWrapped", "updateDisplaySetting", "openDisplaySettings",
                "authenticateGitHub", "signOutGitHub", "configureBackend", "configureTeamServer",
                "pickFolder", "analyzeFolder", "analyzeModelUsage" ->
                    log.info("Ignoring webview command not supported in JetBrains: $command")

                "jsError" -> {
                    val msg = """"message"\s*:\s*"([^"]+)"""".toRegex()
                        .find(rawMessage)?.groupValues?.get(1) ?: "(no message)"
                    log.error("WebView JS error in view '$currentView': $msg")
                }

                "setPeriodPreference" -> {
                    val period = """"period"\s*:\s*"([^"]+)"""".toRegex()
                        .find(rawMessage)?.groupValues?.get(1)
                    if (period == "day" || period == "week" || period == "month") {
                        currentChartPeriod = period
                        log.info("Chart period preference updated to: $period")
                    }
                }

                "openMethodologySource" -> {
                    // Fixed id -> URL lookup: the webview never supplies the address itself.
                    val source = """"source"\s*:\s*"([^"]+)"""".toRegex()
                        .find(rawMessage)?.groupValues?.get(1)
                    ENVIRONMENTAL_METHODOLOGY_SOURCES[source]?.let { BrowserUtil.browse(it) }
                }

                else -> log.warn("Unknown webview command: $command")
            }
        } catch (e: Exception) {
            log.warn("Failed to parse webview message: ${e.message}")
        }
    }

    /** Parses a webview message, or null when it is not a JSON object. */
    private fun parseMessage(rawMessage: String): JsonObject? =
        runCatching { JsonParser.parseString(rawMessage).asJsonObject }.getOrNull()

    private fun JsonObject.stringField(name: String): String? =
        get(name)?.takeIf { it.isJsonPrimitive }?.asString

    private fun copyToClipboard(text: String?) {
        if (text.isNullOrEmpty() || text.length > MAX_CLIPBOARD_CHARS) return
        CopyPasteManager.getInstance().setContents(StringSelection(text))
    }

    /** The plain-text report of the cached diagnostics payload (what "Copy to Clipboard" copies). */
    private fun diagnosticsReport(): String? = runCatching {
        CliBridge.cachedDiagnosticsJson?.let { parseMessage(it)?.stringField("report") }
    }.getOrNull()

    /**
     * Mirrors the VS Code host: puts the rendered share card on the clipboard and opens the
     * platform's compose page, so the user pastes the image into the post.
     */
    private fun shareToSocial(platform: String?, dataUrl: String?) {
        val target = FluencyShare.targetFor(platform)
        if (target == null) {
            log.warn("Ignoring share request for unsupported platform")
            return
        }
        FluencyShare.decodePngDataUrl(dataUrl)?.let { image ->
            CopyPasteManager.getInstance().setContents(ImageSelection(image))
        } ?: log.warn("Share card image missing or invalid; opening ${target.platformName} without it")
        BrowserUtil.browse(target.url)
    }

    /** Drops the in-memory CLI cache and reloads the current view with a spinner while it refetches. */
    private fun reloadCurrentViewFresh() {
        val view = currentView
        CliBridge.invalidateCache()
        browser.loadHTML(WebviewResources.buildHtml(view, hostBridgeInjectFunction = hostBridge.inject("payload")))
        prefetchAndLoadView(view)
    }

    /**
     * Maps a view name to the message command the webview bundle listens for.
     * Each bundle has its own expected command name for live updates.
     */
    private fun viewToUpdateCommand(view: String): String = when (view) {
        "chart" -> "updateChartData"
        else -> "updateStats"
    }

    /**
     * Navigates to a different view by fetching CLI data first, then loading
     * the HTML with data pre-embedded so the bundle sees it at bootstrap.
     */
    private fun navigateToView(view: String) {
        if (view == currentView) {
            // Same view — for views with message listeners, dispatch an update.
            // For views without (maturity), reload with fresh data.
            if (viewHasMessageListener(view)) {
                refreshStatsAsync()
            } else {
                navigateWithFreshData(view)
            }
            return
        }
        currentView = view
        viewGeneration.navigated()
        navigateWithFreshData(view)
    }

    private fun viewHasMessageListener(view: String): Boolean = when (view) {
        "details", "chart", "usage", "environmental", WORK_ITEMS_VIEW -> true
        else -> false // maturity, diagnostics, efficiency have no live-update listener
    }

    /**
     * Navigates to [view] using cached data if available (instant, no spinner),
     * or fetches fresh data with a loading spinner if cache is cold.
     */
    private fun navigateWithFreshData(view: String) {
        if (view == WORK_ITEMS_VIEW) {
            initialLoadDone = true
            loadWorkItemsView()
            return
        }
        initialLoadDone = true
        // Cache holds the view: load immediately, no spinner. Otherwise (cold, evicted, or the
        // Diagnostics payload, which is its own CLI call) loadViewFromCache shows the spinner
        // and fetches off the EDT.
        loadViewFromCache(view)
    }

    /**
     * Builds the Scoring Guide payload from the `fluencyLevelData.json` rubric
     * bundled with the plugin. The rubric is static reference data — the same
     * file the fluency scores are calculated against — so it needs no CLI
     * round trip; only `backendConfigured` (which gates the Team Dashboard nav
     * button) is derived from cached CLI stats.
     *
     * Returns the literal `"null"` when the rubric is missing or malformed, so
     * the webview renders "No data available." instead of throwing on an
     * empty category list — mirrors the Visual Studio host's degraded path.
     */
    private fun buildFluencyLevelJson(): String {
        val categories = WebviewResources.loadFluencyLevelRubric()
        if (categories == null) {
            log.warn("Scoring Guide: rubric missing or malformed")
            return "null"
        }
        val backendConfigured = extractBackendConfigured(CliBridge.cachedFluencyJson ?: CliBridge.cachedAllJson(workspaceFolders))
        return "{\"categories\":$categories,\"isDebugMode\":false,\"backendConfigured\":$backendConfigured}"
    }

    /** Regex-extracts the top-level `"backendConfigured"` boolean from a cached CLI JSON blob. */
    private fun extractBackendConfigured(json: String?): Boolean {
        if (json == null) return false
        return """"backendConfigured"\s*:\s*true""".toRegex().containsMatchIn(json)
    }

    /**
     * Appends the current plugin display settings (compactNumbers, use24HourTime)
     * to the JSON object that is sent to the webview, so the bundle can apply
     * the same formatting rules as the VS Code extension.
     */
    private fun injectSettings(json: String): String {
        val trimmed = json.trimEnd()
        if (!trimmed.endsWith("}")) return json
        val settings = PluginSettings.instance.state
        val fragment = ",\"compactNumbers\":${settings.compactNumbers},\"use24HourTime\":${settings.use24HourTime}" +
            (if (settings.monthlyCostBudget > 0.0) ",\"monthlyBudget\":${settings.monthlyCostBudget}" else "")
        return trimmed.dropLast(1) + fragment + "}"
    }

    /**
     * Extracts a top-level key from a JSON object string.
     * e.g. extractJsonKey('{"details":{...},"chart":{...}}', "details") -> '{...}'
     */
    private fun extractJsonKey(json: String, key: String): String {
        return try {
            // Use a simple approach: parse with built-in javax.script or regex
            // Since we just need one top-level key, use indexOf-based extraction
            val searchKey = "\"$key\""
            val keyIdx = json.indexOf(searchKey)
            if (keyIdx < 0) return json

            // Find the colon after the key
            val colonIdx = json.indexOf(':', keyIdx + searchKey.length)
            if (colonIdx < 0) return json

            // Find the start of the value (skip whitespace)
            var valueStart = colonIdx + 1
            while (valueStart < json.length && json[valueStart].isWhitespace()) valueStart++
            if (valueStart >= json.length) return json

            // If value starts with '{' or '[', find matching close bracket
            val startChar = json[valueStart]
            if (startChar == '{' || startChar == '[') {
                val endChar = if (startChar == '{') '}' else ']'
                var depth = 0
                var inString = false
                var escaped = false
                var i = valueStart
                while (i < json.length) {
                    val c = json[i]
                    if (escaped) { escaped = false; i++; continue }
                    if (c == '\\' && inString) { escaped = true; i++; continue }
                    if (c == '"') { inString = !inString; i++; continue }
                    if (!inString) {
                        if (c == startChar) depth++
                        else if (c == endChar) {
                            depth--
                            if (depth == 0) return json.substring(valueStart, i + 1)
                        }
                    }
                    i++
                }
            }
            json // fallback
        } catch (_: Exception) {
            json
        }
    }

    override fun dispose() {
        // The shared CliBridge outlives this panel; do not keep this project's full payload around.
        CliBridge.evictWorkspace(workspaceFolders)
        hostBridge.dispose()
        browser.dispose()
    }
}

/** Where "Open GitHub Issue" in the Diagnostics view goes; fixed, never taken from the webview. */
private const val NEW_ISSUE_URL = "https://github.com/rajbos/ai-engineering-fluency/issues/new"

/** Longest text the webview may put on the clipboard (a diagnostics report is a few hundred KB at most). */
private const val MAX_CLIPBOARD_CHARS = 2_000_000

/** An image on the clipboard, so a rendered share card can be pasted into a post. */
private class ImageSelection(private val image: BufferedImage) : Transferable {
    override fun getTransferDataFlavors(): Array<DataFlavor> = arrayOf(DataFlavor.imageFlavor)
    override fun isDataFlavorSupported(flavor: DataFlavor): Boolean = flavor == DataFlavor.imageFlavor
    override fun getTransferData(flavor: DataFlavor): Any {
        if (!isDataFlavorSupported(flavor)) throw java.awt.datatransfer.UnsupportedFlavorException(flavor)
        return image
    }
}
