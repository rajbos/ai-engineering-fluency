package com.github.rajbos.aiengineeringfluency

import java.util.Locale
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotEquals
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertTrue

/**
 * WV-03 (docs/SECURITY-TESTING.md): the JCEF panel serves a nonce-based CSP, and
 * every script it inlines (bridge, shim, payload, bundle, hide scripts) carries
 * that nonce, so markup injected into the page cannot run script.
 *
 * Pure JVM: the resource loader is injected, so no IDE or JCEF browser is started.
 */
class WebviewResourcesCspTest {

    private val loader: (String) -> String? = { path ->
        when (path) {
            "/webview/vscode-shim.js" -> "/*shim*/"
            "/webview/localization.en.json" -> """{"title":"Details"}"""
            else -> if (path.startsWith("/webview/") && path.endsWith(".js")) "/*bundle*/" else null
        }
    }

    private fun html(view: String) =
        WebviewResources.buildHtml(view, "bridge()", "{}", Locale.ENGLISH, loader)

    private fun csp(html: String): String {
        val match = Regex("""http-equiv="Content-Security-Policy" content="([^"]*)"""").find(html)
        assertNotNull(match, "page has no CSP meta tag")
        return match!!.groupValues[1]
    }

    private fun nonceOf(policy: String): String {
        val match = Regex("""script-src 'nonce-([^']+)';""").find(policy)
        assertNotNull(match, "script-src does not allow only a nonce: $policy")
        return match!!.groupValues[1]
    }

    @Test
    fun everyViewServesANonceOnlyScriptPolicy() {
        for (view in listOf("details", "chart", "usage", "environmental", "maturity", "fluency-level-viewer")) {
            val page = html(view)
            val policy = csp(page)
            assertTrue(policy.startsWith("default-src 'none';"), "$view: $policy")
            val scriptSrc = policy.substringAfter("script-src").substringBefore(";")
            assertFalse(scriptSrc.contains("unsafe-inline"), "$view: $scriptSrc")
            assertFalse(scriptSrc.contains("unsafe-eval"), "$view: $scriptSrc")
            nonceOf(policy)
        }
    }

    @Test
    fun everyScriptTagCarriesThePageNonce() {
        for (view in listOf("details", "usage", "maturity")) {
            val page = html(view)
            val nonce = nonceOf(csp(page))
            val tags = Regex("""<script\b[^>]*>""").findAll(page).map { it.value }.toList()
            assertTrue(tags.size >= 6, "$view: expected bridge, shim, payload, localization, loading and bundle scripts")
            tags.forEach { assertEquals("<script nonce=\"$nonce\">", it, "$view: script tag without the page nonce") }
        }
    }

    @Test
    fun eachPageGetsAFreshNonce() {
        assertNotEquals(nonceOf(csp(html("details"))), nonceOf(csp(html("details"))))
    }

    @Test
    fun errorPageForbidsScriptAndEscapesTheMessage() {
        val page = WebviewResources.buildErrorHtml("<script>alert(1)</script>")
        assertEquals("default-src 'none'; style-src 'unsafe-inline';", csp(page))
        assertFalse(page.contains("<script"))
    }
}
