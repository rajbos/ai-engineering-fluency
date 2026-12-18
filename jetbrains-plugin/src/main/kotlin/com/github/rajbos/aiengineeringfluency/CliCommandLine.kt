package com.github.rajbos.aiengineeringfluency

/**
 * Builds the CLI argument list. Kept apart from [CliBridge] (whose initializer needs the running
 * IDE) so it can be unit-tested on a plain JVM.
 */
internal object CliCommandLine {

    /** CLI sub-commands that accept `--workspace`; the others reject unknown options. */
    private val COMMANDS_WITH_WORKSPACE = setOf("all", "usage-analysis")

    /** `<exe> <command> --json [--workspace <folder>]...` */
    fun build(exe: String, command: String, workspaceFolders: List<String>): List<String> {
        val args = mutableListOf(exe, command, "--json")
        if (command in COMMANDS_WITH_WORKSPACE) {
            workspaceFolders.filter { it.isNotBlank() }.distinct().forEach { args += listOf("--workspace", it) }
        }
        return args
    }
}
