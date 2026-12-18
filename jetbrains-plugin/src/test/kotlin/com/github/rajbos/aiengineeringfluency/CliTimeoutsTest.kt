package com.github.rajbos.aiengineeringfluency

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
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
        assertEquals("Wait longer (5 min)", CliTimeouts.extendedRetryLabel("details"))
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
}
