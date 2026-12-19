package com.github.rajbos.aiengineeringfluency

import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class ViewGenerationTest {

    @Test
    fun `a load with no navigation since it started is current`() {
        val views = ViewGeneration()
        val token = views.token()
        assertTrue(views.isCurrent(token))
    }

    @Test
    fun `navigating away makes an older load stale, for its result and its failure alike`() {
        val views = ViewGeneration()
        val token = views.token()
        views.navigated()
        assertFalse(views.isCurrent(token))
    }

    @Test
    fun `leaving and coming back to the same view still makes the older load stale`() {
        val views = ViewGeneration()
        val token = views.token()
        views.navigated() // to Details
        views.navigated() // back to Efficiency
        assertFalse(views.isCurrent(token))
        assertTrue(views.isCurrent(views.token()))
    }
}
