package com.github.rajbos.aiengineeringfluency

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Test

/**
 * Two projects open at once share one [CliBridge]; the `all` payload (Workspace Health, tool
 * curation) must never cross from one to the other. Pure JVM, no IDE.
 */
class WorkspaceKeyedCacheTest {

    @Test
    fun `a project never reads another project's cached payload`() {
        val cache = WorkspaceKeyedCache()
        cache[listOf("/proj/a")] = "A"
        cache[listOf("/proj/b")] = "B"
        assertEquals("A", cache[listOf("/proj/a")])
        assertEquals("B", cache[listOf("/proj/b")])
        assertNull(cache[listOf("/proj/c")])
    }

    @Test
    fun `a project without a folder has its own slot`() {
        val cache = WorkspaceKeyedCache()
        cache[emptyList()] = "none"
        assertNull(cache[listOf("/proj/a")])
        assertEquals("none", cache[emptyList()])
    }

    @Test
    fun `blank and repeated folders key the same as the clean list`() {
        val cache = WorkspaceKeyedCache()
        cache[listOf("/proj/a", "", "/proj/a")] = "A"
        assertEquals("A", cache[listOf("/proj/a")])
    }

    @Test
    fun `clear drops every project's entry`() {
        val cache = WorkspaceKeyedCache()
        cache[listOf("/proj/a")] = "A"
        cache[listOf("/proj/b")] = "B"
        cache.clear()
        assertNull(cache[listOf("/proj/a")])
        assertNull(cache[listOf("/proj/b")])
    }
}
