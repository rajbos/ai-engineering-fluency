package com.github.rajbos.aiengineeringfluency

/**
 * What the UI thread does for a view: use a payload it already holds, or hand the work to a
 * background thread. The cache is bounded (see [WorkspaceKeyedCache]), so "not cached" is a normal
 * outcome and must never turn into a CLI run on the EDT. Pure JVM, so it is unit-tested.
 */
internal sealed interface ViewLoadPlan {
    data class UsePayload(val json: String) : ViewLoadPlan
    data object FetchOffEdt : ViewLoadPlan

    companion object {
        fun of(cachedJson: String?): ViewLoadPlan = if (cachedJson != null) UsePayload(cachedJson) else FetchOffEdt
    }
}
