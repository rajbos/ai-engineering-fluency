package com.github.rajbos.aiengineeringfluency

import java.util.Locale
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

/**
 * The Work view (`work-items.js`) is hosted like the other bundles but reads `{ data, loading }`
 * from `__INITIAL_WORK_ITEMS__`, listens for `data` / `error` messages and has no nav row of its
 * own. Pure JVM: the resource loader is injected, so no IDE is started.
 */
class WebviewResourcesWorkItemsTest {

    private val loader: (String) -> String? = { path -> if (path.endsWith(".js")) "/*stub*/" else null }

    private fun html(view: String, initial: String? = null) =
        WebviewResources.buildHtml(view, "bridge()", initial, Locale.ENGLISH, loader)

    @Test
    fun `the Work view reads its payload from the bundle's own global`() {
        assertEquals("__INITIAL_WORK_ITEMS__", WebviewResources.viewToGlobalKey("work-items"))
    }

    @Test
    fun `the CLI report is embedded under data, not as the bare payload`() {
        val cli = """ {"lastUpdated":"2026-11-29T12:00:00.000Z","windowDays":30,"items":[],"ungroupedCount":0,"totals":{}} """
        val initial = WebviewResources.workItemsInitialJson(cli)
        assertEquals(
            """{"data":{"lastUpdated":"2026-11-29T12:00:00.000Z","windowDays":30,"items":[],"ungroupedCount":0,"totals":{}},"loading":false}""",
            initial,
        )
        val page = html("work-items", initial)
        assertTrue(page.contains("window.__INITIAL_WORK_ITEMS__ = $initial"), "wrapped payload missing from the page")
    }

    @Test
    fun `a refresh is pushed as a data message and a failure as an error message`() {
        assertEquals("""{"command":"data","data":{"items":[]}}""", WebviewResources.workItemsDataMessage("""{"items":[]}"""))
        assertEquals("""{"command":"error"}""", WebviewResources.workItemsDataMessage(null))
    }

    @Test
    fun `the Work view gets a way back, other views do not`() {
        assertTrue(html("work-items").contains("btn-back-to-details"), "no way back from the Work view")
        assertTrue(html("work-items").contains("showDetails"))
        assertFalse(html("details").contains("btn-back-to-details"))
    }

    @Test
    fun `initialJsonForView wraps only the Work payload`() {
        val bare = "{\"items\":[]}"
        assertEquals(WebviewResources.workItemsInitialJson(bare), WebviewResources.initialJsonForView("work-items", bare))
        assertEquals(bare, WebviewResources.initialJsonForView("usage", bare))
    }
}
