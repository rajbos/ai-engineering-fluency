package com.github.rajbos.aiengineeringfluency

import java.util.Locale
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

/**
 * Nav buttons for views this plugin does not ship must be hidden: every shared bundle renders
 * them, and TokenTrackerPanel has no handler for their command, so a visible one is a dead
 * click. The plugin does not bundle efficiency.js (see build.gradle.kts) and does not handle
 * `showEfficiency`, so `#btn-efficiency` has to be in the hidden-controls rule.
 *
 * Pure JVM: the resource loader is injected, so no IDE is started.
 */
class WebviewResourcesHiddenControlsTest {

    private val loader: (String) -> String? = { path ->
        if (path.endsWith(".js")) "/*stub*/" else null
    }

    /** The selector list of the rule that hides unsupported controls. */
    private fun hiddenSelectors(view: String): String {
        val html = WebviewResources.buildHtml(view, "bridge()", "{}", Locale.ENGLISH, loader)
        val rule = Regex("""((?:[#.][\w-]+,\s*)*#btn-efficiency,[^{]*)\{\s*display:\s*none""").find(html)
        assertTrue(rule != null, "$view: no hidden-controls rule found")
        return rule!!.groupValues[1]
    }

    @Test
    fun `the Wrapped button of the Details view is hidden, the plugin does not ship Wrapped`() {
        assertTrue(hiddenSelectors("details").contains("#btn-wrapped"), "details: #btn-wrapped is not hidden")
    }

    @Test
    fun `the Efficiency nav button is hidden in every shipped view`() {
        for (view in listOf("details", "chart", "usage", "diagnostics", "environmental", "maturity", "fluency-level-viewer")) {
            assertTrue(hiddenSelectors(view).contains("#btn-efficiency"), "$view: #btn-efficiency is not hidden")
        }
    }

    @Test
    fun `the Repository PRs tab stays hidden but Workspace Health and By Repository are not`() {
        val html = WebviewResources.buildHtml("usage", "bridge()", "{}", Locale.ENGLISH, loader)
        assertTrue(html.contains(""".tab-button[data-tab="repos"]"""), "usage: the Repository PRs tab is not hidden")
        assertTrue(!html.contains(""".tab-button[data-tab="health"]"""), "usage: the Workspace Health tab is hidden")
        assertTrue(!html.contains("#view-repository"), "stale #view-repository rule is still present")
    }
}

/** What JetBrains must keep visible or hide after diagnostics, sharing and the Cloud Agent decision. */
class WebviewResourcesDiagnosticsAndShareTest {

    private val loader: (String) -> String? = { path -> if (path.endsWith(".js")) "/*stub*/" else null }

    private fun html(view: String) = WebviewResources.buildHtml(view, "bridge()", "{}", Locale.ENGLISH, loader)

    /** Every selector of every `display: none` rule in the page's CSS. */
    private fun hiddenSelectors(view: String): String =
        Regex("""(?s)/\*.*?\*/""").replace(html(view), "").let { css -> Regex("""([^{}]*)\{\s*display:\s*none\s*!important""").findAll(css) }.joinToString(",") { it.groupValues[1] }

    @Test
    fun `the Diagnostics nav button and the share section are visible`() {
        val hidden = hiddenSelectors("details")
        assertTrue(!hidden.contains("#btn-diagnostics"), "#btn-diagnostics is still hidden")
        assertTrue(!hidden.contains(".share-section"), ".share-section is still hidden")
    }

    @Test
    fun `the Cloud Agent tab of the Usage view is hidden`() {
        val hidden = hiddenSelectors("usage")
        assertTrue(hidden.contains(".tab-button[data-tab=\"agent\"]"), "agent tab button is not hidden")
        assertTrue(hidden.contains("#tab-panel-agent"), "agent tab panel is not hidden")
    }

    @Test
    fun `share controls that need export or GitHub auth are hidden`() {
        val hidden = hiddenSelectors("maturity")
        for (selector in listOf("#btn-export-toggle", "#btn-share-issue", ".export-dropdown-container")) {
            assertTrue(hidden.contains(selector), "$selector is not hidden")
        }
    }

    @Test
    fun `Diagnostics settings group and VS Code only actions are hidden`() {
        val hidden = hiddenSelectors("diagnostics")
        for (selector in listOf(".group-tab[data-group=\"settings\"]", ".tab[data-tab=\"model-usage\"]", ".tab[data-tab=\"path-analyzer\"]", "#btn-reset-insights-tab")) {
            assertTrue(hidden.contains(selector), "$selector is not hidden")
        }
    }
}

/** What JetBrains must keep visible or hide after diagnostics, sharing and the Cloud Agent decision. */
class WebviewResourcesDiagnosticsAndShareTest {

    private val loader: (String) -> String? = { path -> if (path.endsWith(".js")) "/*stub*/" else null }

    private fun html(view: String) = WebviewResources.buildHtml(view, "bridge()", "{}", Locale.ENGLISH, loader)

    /** Every selector of every `display: none` rule in the page's CSS. */
    private fun hiddenSelectors(view: String): String =
        Regex("""(?s)/\*.*?\*/""").replace(html(view), "").let { css -> Regex("""([^{}]*)\{\s*display:\s*none\s*!important""").findAll(css) }.joinToString(",") { it.groupValues[1] }

    @Test
    fun `the Diagnostics nav button and the share section are visible`() {
        val hidden = hiddenSelectors("details")
        assertTrue(!hidden.contains("#btn-diagnostics"), "#btn-diagnostics is still hidden")
        assertTrue(!hidden.contains(".share-section"), ".share-section is still hidden")
    }

    @Test
    fun `the Cloud Agent tab of the Usage view is hidden`() {
        val hidden = hiddenSelectors("usage")
        assertTrue(hidden.contains(".tab-button[data-tab=\"agent\"]"), "agent tab button is not hidden")
        assertTrue(hidden.contains("#tab-panel-agent"), "agent tab panel is not hidden")
    }

    @Test
    fun `share controls that need export or GitHub auth are hidden`() {
        val hidden = hiddenSelectors("maturity")
        for (selector in listOf("#btn-export-toggle", "#btn-share-issue", ".export-dropdown-container")) {
            assertTrue(hidden.contains(selector), "$selector is not hidden")
        }
    }

    @Test
    fun `Diagnostics settings group and VS Code only actions are hidden`() {
        val hidden = hiddenSelectors("diagnostics")
        for (selector in listOf(".group-tab[data-group=\"settings\"]", ".tab[data-tab=\"model-usage\"]", ".tab[data-tab=\"path-analyzer\"]", "#btn-reset-insights-tab")) {
            assertTrue(hidden.contains(selector), "$selector is not hidden")
        }
    }
}
