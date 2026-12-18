package com.github.rajbos.aiengineeringfluency

/**
 * Timeouts and retry wording for the CLI calls. Kept apart from [CliBridge] (whose initializer needs
 * the running IDE) so it can be unit-tested on a plain JVM.
 */
internal object CliTimeouts {
    /** Timeout for the commands behind most views (`all`, `fluency`, `diagnostics`, ...). */
    const val DEFAULT_SECONDS = 120L

    /** What "Wait longer" sets the default timeout to for the next attempt. */
    const val EXTENDED_SECONDS = 300L

    /**
     * `efficiency --json` analyzes about three months of sessions, so a first (uncached) run on a
     * large history can take many minutes, far past [DEFAULT_SECONDS]; later runs reuse the CLI's cache.
     */
    const val EFFICIENCY_SECONDS = 900L

    /** The Efficiency timeout after "Wait longer": it has to exceed [EFFICIENCY_SECONDS] to give the run more time. */
    const val EFFICIENCY_EXTENDED_SECONDS = 1800L

    /**
     * Views whose data comes from a CLI command of their own, not from the shared `all`/`fluency`
     * prefetch. Loading them must not wait on (or fail because of) that prefetch.
     */
    private val STANDALONE_VIEWS = setOf("efficiency", "diagnostics")

    /** True when [view] needs the shared `all`/`fluency` prefetch before it can be shown. */
    fun needsSharedPrefetch(view: String): Boolean = view !in STANDALONE_VIEWS

    /**
     * The Efficiency timeout for a given base timeout ([CliBridge.timeoutSeconds]): the normal one,
     * or the longer one once the user chose "Wait longer" (which raises the base above the default).
     */
    fun efficiencySeconds(baseSeconds: Long): Long =
        if (baseSeconds > DEFAULT_SECONDS) EFFICIENCY_EXTENDED_SECONDS else EFFICIENCY_SECONDS

    /** Label of the "Wait longer" retry button for [view], naming the time it will actually wait. */
    fun extendedRetryLabel(view: String): String =
        "Wait longer (${(if (view == "efficiency") EFFICIENCY_EXTENDED_SECONDS else EXTENDED_SECONDS) / 60} min)"
}
