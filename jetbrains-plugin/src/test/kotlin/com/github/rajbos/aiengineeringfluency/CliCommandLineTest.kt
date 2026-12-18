package com.github.rajbos.aiengineeringfluency

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test

/**
 * The CLI runs from its own install folder, so the open project reaches it only through
 * `--workspace`. Only the commands that understand the option get it: commander rejects unknown
 * options, so passing it to `fluency` would fail the whole fetch.
 *
 * Pure JVM: only the argument list is built, no process is started.
 */
class CliCommandLineTest {

    @Test
    fun `all and usage-analysis receive each open project as --workspace`() {
        assertEquals(
            listOf("cli", "all", "--json", "--workspace", "C:\\proj"),
            CliCommandLine.build("cli", "all", listOf("C:\\proj")),
        )
        assertEquals(
            listOf("cli", "usage-analysis", "--json", "--workspace", "/a", "--workspace", "/b"),
            CliCommandLine.build("cli", "usage-analysis", listOf("/a", "/b")),
        )
    }

    @Test
    fun `blank and duplicate folders are dropped`() {
        assertEquals(
            listOf("cli", "all", "--json", "--workspace", "/a"),
            CliCommandLine.build("cli", "all", listOf("", " ", "/a", "/a")),
        )
    }

    @Test
    fun `no open project leaves the command line unchanged`() {
        assertEquals(listOf("cli", "all", "--json"), CliCommandLine.build("cli", "all", emptyList()))
    }

    @Test
    fun `commands that do not accept --workspace never get it`() {
        assertEquals(
            listOf("cli", "fluency", "--json"),
            CliCommandLine.build("cli", "fluency", listOf("/a")),
        )
    }
    @Test
    fun `work-items is run without --workspace, the command rejects it`() {
        assertEquals(
            listOf("cli", "work-items", "--json"),
            CliCommandLine.build("cli", "work-items", listOf("/a")),
        )
    }
}
