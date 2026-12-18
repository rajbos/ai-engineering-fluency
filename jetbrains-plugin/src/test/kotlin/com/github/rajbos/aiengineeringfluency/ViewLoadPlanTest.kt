package com.github.rajbos.aiengineeringfluency

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test

class ViewLoadPlanTest {

    @Test
    fun `a cached payload is used as is`() {
        assertEquals(ViewLoadPlan.UsePayload("{}"), ViewLoadPlan.of("{}"))
    }

    @Test
    fun `a missing or evicted payload is fetched off the EDT, never inline`() {
        assertEquals(ViewLoadPlan.FetchOffEdt, ViewLoadPlan.of(null))
    }

    @Test
    fun `an empty but present payload is still used`() {
        assertEquals(ViewLoadPlan.UsePayload(""), ViewLoadPlan.of(""))
    }
}
