package com.github.rajbos.aiengineeringfluency

import com.google.gson.JsonParser
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

/** The load-error card shows the CLI's message as text, never as markup. */
class LoadErrorOverlayTest {

    private val label = "Wait longer (20 min)"

    /** The string the script assigns as the message's `textContent`, decoded back from its literal. */
    private fun shownMessage(script: String): String {
        val match = Regex("""'#load-error-message'\)\.textContent = (".*");""").find(script)
        assertNotNull(match, "message is not assigned as textContent:\n$script")
        return JsonParser.parseString(match!!.groupValues[1]).asString
    }

    /** The script without its message must not depend on the message: nothing of it reaches the markup. */
    private fun assertShownAsTextOnly(message: String) {
        val script = LoadErrorOverlay.script(message, label)
        assertEquals(message, shownMessage(script))
        val literal = LoadErrorOverlay.jsStringLiteral(message)
        assertEquals(LoadErrorOverlay.script("", label), script.replace(literal, "\"\""))
    }

    @Test
    fun markupInTheMessageStaysText() {
        val message = """CLI failed: <img src="x"> <b>bold</b> </script> &amp;"""
        assertShownAsTextOnly(message)
        assertFalse(LoadErrorOverlay.script(message, label).contains("<img"))
    }

    @Test
    fun quotesAndBackslashesSurvive() {
        assertShownAsTextOnly("""can't read "C:\Users\new\table" \' \" \\""")
    }

    @Test
    fun lineBreaksSurviveAndNeverEndTheLiteral() {
        val message = "first\nsecond\r\nthird\u2028fourth\u2029fifth"
        assertShownAsTextOnly(message)
        val literal = LoadErrorOverlay.jsStringLiteral(message)
        assertFalse(literal.any { it in "\n\r\u2028\u2029" }, literal)
        // pre-wrap is what makes the line breaks visible in a textContent value.
        assertTrue(LoadErrorOverlay.script(message, label).contains("""id="load-error-message" style="font-size:12px;color:#999;max-width:480px;margin:0 auto;white-space:pre-wrap"""))
    }

    @Test
    fun timeoutOffersBothRetryButtonsWithoutInlineHandlers() {
        val script = LoadErrorOverlay.script("CLI timed out after 120s <b>", label)
        assertEquals("CLI timed out after 120s <b>", shownMessage(script))
        assertTrue(script.contains("onClick(overlay.querySelector('#load-error-retry'), 'retry');"))
        assertTrue(script.contains("onClick(waitLonger, 'retryWithExtendedTimeout');"))
        assertTrue(script.contains("waitLonger.textContent = \"$label\";"))
        // The panel's CSP blocks inline event handler attributes.
        assertFalse(Regex("""\son\w+=""").containsMatchIn(script), script)
    }

    @Test
    fun otherErrorsHaveNoRetryButtonsButKeepTheIssueLink() {
        val script = LoadErrorOverlay.script("CLI exited with code 1", label)
        assertFalse(script.contains("<button"))
        assertTrue(script.contains("""<a href="https://github.com/rajbos/ai-engineering-fluency/issues" target="_blank""""))
        assertTrue(script.contains("Report an issue"))
    }
}
