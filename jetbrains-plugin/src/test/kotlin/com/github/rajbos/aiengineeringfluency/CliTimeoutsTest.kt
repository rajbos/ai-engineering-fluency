package com.github.rajbos.aiengineeringfluency

import java.io.IOException
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Test

class CliTimeoutsTest {

    @Test
    fun `Efficiency uses its own timeout at the default base`() {
        assertEquals(CliTimeouts.EFFICIENCY_SECONDS, CliTimeouts.efficiencySeconds(CliTimeouts.DEFAULT_SECONDS))
    }

    @Test
    fun `Wait longer gives Efficiency more time than its normal timeout`() {
        val extended = CliTimeouts.efficiencySeconds(CliTimeouts.EXTENDED_SECONDS)
        assertTrue(extended > CliTimeouts.EFFICIENCY_SECONDS, "extended retry must exceed the normal Efficiency timeout, was $extended")
    }

    @Test
    fun `the Wait longer label names the time the retry really waits`() {
        assertEquals("Wait longer (20 min)", CliTimeouts.extendedRetryLabel("details"))
        assertEquals("Wait longer (${CliTimeouts.EFFICIENCY_EXTENDED_SECONDS / 60} min)", CliTimeouts.extendedRetryLabel("efficiency"))
    }

    @Test
    fun `standalone views skip the shared all and fluency prefetch`() {
        assertFalse(CliTimeouts.needsSharedPrefetch("efficiency"))
        assertFalse(CliTimeouts.needsSharedPrefetch("diagnostics"))
        for (view in listOf("details", "chart", "usage", "environmental", "maturity")) {
            assertTrue(CliTimeouts.needsSharedPrefetch(view), view)
        }
    }

    @Test
    fun `the first run gets the long timeout, later runs the base one`() {
        assertEquals(CliTimeouts.FIRST_RUN_SECONDS, CliTimeouts.firstAttemptSeconds(CliTimeouts.DEFAULT_SECONDS, false))
        assertEquals(CliTimeouts.DEFAULT_SECONDS, CliTimeouts.firstAttemptSeconds(CliTimeouts.DEFAULT_SECONDS, true))
        assertEquals(CliTimeouts.EXTENDED_SECONDS, CliTimeouts.firstAttemptSeconds(CliTimeouts.EXTENDED_SECONDS, false))
    }

    @Test
    fun `a timed out run is retried once with the long timeout`() {
        val attempts = mutableListOf<Long>()
        val result = CliTimeouts.retryOnTimeout(CliTimeouts.DEFAULT_SECONDS) { seconds ->
            attempts += seconds
            if (attempts.size == 1) throw CliTimeoutException(seconds)
            "{}"
        }
        assertEquals("{}", result)
        assertEquals(listOf(CliTimeouts.DEFAULT_SECONDS, CliTimeouts.FIRST_RUN_SECONDS), attempts)
    }

    @Test
    fun `a run that times out twice fails with a timeout message`() {
        var attempts = 0
        val error = assertThrows(CliTimeoutException::class.java) {
            CliTimeouts.retryOnTimeout(CliTimeouts.DEFAULT_SECONDS) { seconds ->
                attempts++
                throw CliTimeoutException(seconds)
            }
        }
        assertEquals(2, attempts)
        // TokenTrackerPanel offers the retry buttons on this wording.
        assertTrue(error.message!!.contains("timed out"))
    }

    @Test
    fun `other failures are not retried`() {
        var attempts = 0
        assertThrows(IOException::class.java) {
            CliTimeouts.retryOnTimeout(CliTimeouts.DEFAULT_SECONDS) { _ ->
                attempts++
                throw IOException("CLI exited 1")
            }
        }
        assertEquals(1, attempts)
    }
}
