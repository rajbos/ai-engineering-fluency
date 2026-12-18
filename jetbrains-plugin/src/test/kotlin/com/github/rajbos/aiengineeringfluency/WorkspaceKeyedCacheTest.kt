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

    @Test
    fun `remove evicts only that project`() {
        val cache = WorkspaceKeyedCache()
        cache[listOf("/proj/a")] = "A"
        cache[listOf("/proj/b")] = "B"
        cache.remove(listOf("/proj/a"))
        assertNull(cache[listOf("/proj/a")])
        assertEquals("B", cache[listOf("/proj/b")])
    }

    @Test
    fun `the cache is capped and drops the least recently used project`() {
        val cache = WorkspaceKeyedCache(maxEntries = 2)
        cache[listOf("/a")] = "A"
        cache[listOf("/b")] = "B"
        assertEquals("A", cache[listOf("/a")]) // /a is now more recent than /b
        cache[listOf("/c")] = "C"
        assertEquals(2, cache.size)
        assertNull(cache[listOf("/b")])
        assertEquals("A", cache[listOf("/a")])
        assertEquals("C", cache[listOf("/c")])
    }

    @Test
    fun `opening many projects never holds more than the default cap`() {
        val cache = WorkspaceKeyedCache()
        for (i in 1..20) { cache[listOf("/proj/$i")] = "payload $i" }
        assertEquals(WorkspaceKeyedCache.DEFAULT_MAX_ENTRIES, cache.size)
    }
}
