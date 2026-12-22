package com.github.rajbos.aiengineeringfluency

import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutionException
import java.util.concurrent.FutureTask

/**
 * Lets callers that ask for the same [K] while it is being computed share that one computation.
 * A first CLI run takes minutes, and every navigation in the meantime would otherwise start
 * another process over the same session history.
 */
internal class SingleFlight<K : Any, V> {
    private val running = ConcurrentHashMap<K, FutureTask<V>>()

    /** Runs [compute] for [key], or waits for the run already going. Blocks; never call on the EDT. */
    fun run(key: K, compute: () -> V): V {
        val task = FutureTask(compute)
        val owner = running.putIfAbsent(key, task)
        if (owner == null) {
            try {
                task.run()
            } finally {
                running.remove(key, task)
            }
        }
        try {
            return (owner ?: task).get()
        } catch (e: ExecutionException) {
            throw e.cause ?: e
        }
    }
}
