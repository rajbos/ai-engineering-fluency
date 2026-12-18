package com.github.rajbos.aiengineeringfluency

/**
 * Counts navigations between views, so a background load can tell whether the user moved on while
 * it ran. A load takes a [token] before it starts and checks [isCurrent] when its result (or its
 * failure) arrives: a stale result must not replace the view the user went to, not even with an
 * error. Leaving a view and coming back to it also makes older tokens stale.
 *
 * Accessed on the EDT only. Pure JVM, so it is unit-tested without an IDE.
 */
internal class ViewGeneration {
    private var generation = 0

    /** The token for a load starting now. */
    fun token(): Int = generation

    /** Records a navigation to another view: every token taken before it becomes stale. */
    fun navigated() {
        generation++
    }

    /** True when no navigation happened since [token] was taken. */
    fun isCurrent(token: Int): Boolean = token == generation
}
