package com.github.rajbos.aiengineeringfluency

import java.util.concurrent.ConcurrentHashMap

/**
 * CLI output that depends on the open project, keyed by the project folder(s) it was produced
 * for. [CliBridge] is shared by every open project's panel, so a single slot would let one
 * project show (or refresh into) another project's Workspace Health and tool curation.
 * Pure JVM, so it can be unit-tested without an IDE.
 */
internal class WorkspaceKeyedCache {
    private val entries = ConcurrentHashMap<List<String>, String>()

    operator fun get(workspaceFolders: List<String>): String? = entries[keyOf(workspaceFolders)]

    operator fun set(workspaceFolders: List<String>, json: String) {
        entries[keyOf(workspaceFolders)] = json
    }

    fun clear() = entries.clear()

    companion object {
        /** Folders as the CLI receives them (see [CliCommandLine.build]): trimmed-blank dropped, de-duplicated, order kept. */
        fun keyOf(workspaceFolders: List<String>): List<String> =
            workspaceFolders.filter { it.isNotBlank() }.distinct()
    }
}
