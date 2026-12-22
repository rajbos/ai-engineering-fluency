package com.github.rajbos.aiengineeringfluency

import java.io.IOException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Test

class SingleFlightTest {

    @Test
    fun `a caller arriving during a run shares its result`() {
        val flight = SingleFlight<String, String>()
        val runs = AtomicInteger()
        val started = CountDownLatch(1)
        val release = CountDownLatch(1)
        val results = java.util.concurrent.ConcurrentLinkedQueue<String>()
        val compute = {
            runs.incrementAndGet()
            started.countDown()
            release.await(5, TimeUnit.SECONDS)
            "payload"
        }
        val first = thread { results += flight.run("all", compute) }
        started.await(5, TimeUnit.SECONDS)
        val second = thread { results += flight.run("all", compute) }
        // The second caller is parked on the first run's result before it is released.
        val deadline = System.currentTimeMillis() + 5_000
        while (second.state != Thread.State.WAITING && System.currentTimeMillis() < deadline) Thread.sleep(5)
        release.countDown()
        first.join(5_000)
        second.join(5_000)

        assertEquals(1, runs.get())
        assertEquals(listOf("payload", "payload"), results.toList())
    }

    @Test
    fun `a failed run throws its own exception and is not reused`() {
        val flight = SingleFlight<String, String>()
        assertThrows(IOException::class.java) { flight.run("all") { throw IOException("boom") } }
        assertEquals("ok", flight.run("all") { "ok" })
    }
}
