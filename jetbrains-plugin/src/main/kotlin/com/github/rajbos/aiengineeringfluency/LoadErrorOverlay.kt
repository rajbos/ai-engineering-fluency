package com.github.rajbos.aiengineeringfluency

import com.google.gson.Gson

/**
 * Builds the script that replaces the loading overlay with an error card.
 * Kept apart from [TokenTrackerPanel] so it can be unit-tested without an IDE or a JCEF browser.
 */
internal object LoadErrorOverlay {

    /**
     * [message] may quote CLI stderr, and with it paths or session content, so it is only ever
     * assigned as `textContent`; the markup given to `innerHTML` is constant. Its line breaks show
     * through `white-space: pre-wrap`. A timeout also gets the two retry buttons, with
     * [waitLongerLabel] on the second. Their handlers are attached here because the page's CSP
     * (see [WebviewResources.panelCsp]) blocks inline `onclick` attributes.
     */
    fun script(message: String, waitLongerLabel: String): String {
        val isTimeout = message.contains("timed out", ignoreCase = true)

        val retryMarkup = if (isTimeout) """
            '<div style="margin-top:12px;display:flex;gap:8px;justify-content:center">' +
            '<button id="load-error-retry" style="padding:6px 14px;background:#0e639c;color:#fff;border:none;border-radius:4px;cursor:pointer;font-size:12px">Retry</button>' +
            '<button id="load-error-wait-longer" style="padding:6px 14px;background:#3a3d41;color:#ccc;border:1px solid #555;border-radius:4px;cursor:pointer;font-size:12px"></button>' +
            '</div>' +
        """.trimIndent() else ""

        val retrySetup = if (isTimeout) """
            function onClick(button, command) {
                button.addEventListener('click', function() {
                    window.chrome.webview.postMessage(JSON.stringify({ command: command }));
                });
            }
            var waitLonger = overlay.querySelector('#load-error-wait-longer');
            waitLonger.textContent = ${jsStringLiteral(waitLongerLabel)};
            onClick(overlay.querySelector('#load-error-retry'), 'retry');
            onClick(waitLonger, 'retryWithExtendedTimeout');
        """.trimIndent() else ""

        return """
            (function() {
                var overlay = document.getElementById('loading-overlay');
                if (!overlay) return;
                overlay.innerHTML =
                    '<div style="width:100%;max-width:600px;background:var(--vscode-sideBar-background);border:1px solid var(--vscode-panel-border);border-radius:16px;padding:24px 28px;box-shadow:0 8px 32px rgba(0,0,0,0.3);text-align:center">' +
                        '<div style="font-size:32px;margin-bottom:8px">&#x26A0;</div>' +
                        '<div style="font-size:15px;font-weight:600;margin-bottom:8px">Error loading Copilot usage data</div>' +
                        '<div id="load-error-message" style="font-size:12px;color:#999;max-width:480px;margin:0 auto;white-space:pre-wrap;word-break:break-word;text-align:center"></div>' +
                        $retryMarkup
                        '<div style="margin-top:16px;font-size:12px">' +
                            'Something unexpected? <a href="https://github.com/rajbos/ai-engineering-fluency/issues" target="_blank" style="color:#4daafc;text-decoration:none">Report an issue</a>' +
                        '</div>' +
                    '</div>';
                overlay.querySelector('#load-error-message').textContent = ${jsStringLiteral(message)};
                $retrySetup
            })();
        """.trimIndent()
    }

    /**
     * [value] as a quoted JavaScript string literal. Gson's default encoder also escapes
     * U+2028/U+2029 and the HTML characters `<`, `>`, `&`, `=` and `'`.
     */
    internal fun jsStringLiteral(value: String): String = Gson().toJson(value)
}
