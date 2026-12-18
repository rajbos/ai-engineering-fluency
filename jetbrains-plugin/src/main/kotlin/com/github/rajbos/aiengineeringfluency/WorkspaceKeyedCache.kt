package com.github.rajbos.aiengineeringfluency

/**
 * CLI output that depends on the open project, keyed by the project folder(s) it was produced
 * for. [CliBridge] is shared by every open project's panel, so a single slot would let one
 * project show (or refresh into) another project's Workspace Health and tool curation.
 *
 * Each entry is a full-history `all --json` payload, so the cache is bounded: it keeps at most
 * [maxEntries] projects (least recently used goes first), and a panel evicts its own entry when
 * it is disposed. Pure JVM, so it can be unit-tested without an IDE.
 */
internal class WorkspaceKeyedCache(private val maxEntries: Int = DEFAULT_MAX_ENTRIES) {

    init { require(maxEntries >= 1) { "maxEntries must be at least 1" } }

    // Access-ordered, so a read counts as use. All access goes through the lock.
    private val entries = object : LinkedHashMap<List<String>, String>(8, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<List<String>, String>): Boolean = size > maxEntries
    }

    operator fun get(workspaceFolders: List<String>): String? = synchronized(entries) { entries[keyOf(workspaceFolders)] }

    operator fun set(workspaceFolders: List<String>, json: String) {
        synchronized(entries) { entries[keyOf(workspaceFolders)] = json }
    }

    /** Drops the entry for [workspaceFolders], e.g. when its panel is disposed. */
    fun remove(workspaceFolders: List<String>) {
        synchronized(entries) { entries.remove(keyOf(workspaceFolders)) }
    }

    fun clear() = synchronized(entries) { entries.clear() }

    val size: Int get() = synchronized(entries) { entries.size }

    companion object {
        /** Projects kept at once; enough to switch between a few open projects without refetching. */
        const val DEFAULT_MAX_ENTRIES = 3

        /** Folders as the CLI receives them (see [CliCommandLine.build]): blanks dropped, de-duplicated, order kept. */
        fun keyOf(workspaceFolders: List<String>): List<String> =
            workspaceFolders.filter { it.isNotBlank() }.distinct()
    }
}
