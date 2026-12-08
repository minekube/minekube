package com.minekube.runtime

import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.logging.Handler
import java.util.logging.LogRecord
import java.util.logging.Logger
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * How a call from another thread waits for the bundle thread on a platform that waits for calls (`Host.await`, used by
 * the Minestom runtime, with the runtime core's `BundleThread` as the Minestom runtime makes it): through a backlog,
 * whether its tasks work or wait a moment each, and through one long task while the bundle thread works; never half
 * run; not forever when the bundle thread makes no progress; and with a warning, then a skip, when a call waits long.
 */
class AwaitTest {
    private val logger = Logger.getLogger("AwaitTest")
    // The warnings of waiting calls only: a call over 10 ms logs its time too, which no test here is about.
    private val warnings = CopyOnWriteArrayList<String>()
    private val handler = object : Handler() {
        override fun publish(record: LogRecord) {
            if (awaits.containsMatchIn(record.message)) warnings.add(record.message)
        }

        override fun flush() {}
        override fun close() {}
    }.also { logger.addHandler(it) }
    private val platforms = mutableListOf<TestPlatform>()
    private val platform = platform(BundleThread("test bundles"))
    private val host = TestHost(platform)

    @AfterTest
    fun cleanUp() {
        logger.removeHandler(handler)
        platforms.forEach { it.close() }
    }

    @Test
    fun `a call waits through a backlog of working tasks longer than a second and runs`() {
        // Twenty tasks of 100 ms ahead of it: two seconds in which the bundle thread keeps working.
        repeat(20) { platform.runOnBundleThread { work(100) } }
        val ran = AtomicInteger()
        host.awaitCall("backlog") { ran.incrementAndGet() }
        assertEquals(1, ran.get())
    }

    @Test
    fun `a call waits through a backlog of tasks that each sleep, longer than a second, and runs`() {
        // Thirty tasks of 100 ms asleep: the bundle thread is seen sleeping nearly every time, but finishes tasks.
        repeat(30) { platform.runOnBundleThread { Thread.sleep(100) } }
        val ran = AtomicInteger()
        host.awaitCall("sleeping backlog") { ran.incrementAndGet() }
        assertEquals(1, ran.get())
        // A loaded machine may take over 5 s for the backlog and warn that the call waited, but never skips it.
        assertEquals(listOf(), warnings.filter { " skipped" in it })
    }

    @Test
    fun `a call waits through one task that keeps the bundle thread working for two seconds, and runs`() {
        // One task, so the bundle thread neither starts nor finishes one while the call waits: it only works.
        platform.runOnBundleThread { work(2_000) }
        Thread.sleep(50)
        val ran = AtomicInteger()
        val started = System.nanoTime()
        host.awaitCall("long task") { ran.incrementAndGet() }
        val waited = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started)
        assertEquals(1, ran.get())
        assertTrue(waited >= 1_800, "waited $waited ms")
    }

    @Test
    fun `a call the bundle thread has not started is skipped once it made no progress for a second, and never runs after`() {
        val release = CountDownLatch(1)
        platform.runOnBundleThread { release.await() }
        Thread.sleep(50)
        val ran = AtomicInteger()
        val started = System.nanoTime()
        host.awaitCall("stuck") { ran.incrementAndGet() }
        val waited = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started)
        assertTrue(waited in 900..2_000, "waited $waited ms")
        release.countDown()
        platform.drain()
        assertEquals(0, ran.get())
        assertEquals(1, warnings.size, "$warnings")
        assertTrue(warnings[0].contains("stuck from ${Thread.currentThread().name} skipped: the bundle thread made no progress for about "), warnings[0])
        assertTrue(warnings[0].contains("CountDownLatch.await"), warnings[0])
    }

    @Test
    fun `a call is skipped once the bundle thread, working at first, made no progress for a second`() {
        val release = CountDownLatch(1)
        platform.runOnBundleThread {
            work(1_500)
            release.await()
        }
        Thread.sleep(50)
        val ran = AtomicInteger()
        val started = System.nanoTime()
        host.awaitCall("parked later") { ran.incrementAndGet() }
        val waited = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started)
        assertTrue(waited in 2_300..3_500, "waited $waited ms")
        release.countDown()
        platform.drain()
        assertEquals(0, ran.get())
    }

    @Test
    fun `a call that waits long warns once, with where the bundle thread is, and still runs`() {
        val platform = platform(BundleThread("slow bundles", slow = TimeUnit.MILLISECONDS.toNanos(300)))
        val host = TestHost(platform)
        platform.runOnBundleThread { work(1_500) }
        val ran = AtomicInteger()
        host.awaitCall("slow") { ran.incrementAndGet() }
        assertEquals(1, ran.get())
        assertEquals(1, warnings.size, "$warnings")
        assertTrue(warnings[0].contains("slow from ${Thread.currentThread().name} has waited"), warnings[0])
        assertTrue(warnings[0].contains("AwaitTest.work"), warnings[0])
    }

    @Test
    fun `a call the bundle thread has not started within the limit is skipped, however busy the thread, and never runs after`() {
        val platform = platform(BundleThread("busy bundles", limit = TimeUnit.SECONDS.toNanos(1)))
        val host = TestHost(platform)
        platform.runOnBundleThread { work(3_000) }
        Thread.sleep(50)
        val ran = AtomicInteger()
        val started = System.nanoTime()
        host.awaitCall("busy") { ran.incrementAndGet() }
        val waited = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started)
        assertTrue(waited in 900..2_000, "waited $waited ms")
        platform.drain()
        assertEquals(0, ran.get())
        assertEquals(1, warnings.size, "$warnings")
        assertTrue(warnings[0].contains("busy from ${Thread.currentThread().name} skipped: the bundle thread did not start it"), warnings[0])
        assertTrue(warnings[0].contains("AwaitTest.work"), warnings[0])
    }

    @Test
    fun `while the task that held a call past the limit still runs, later calls skip after the stall time, and wait again once it finished`() {
        val platform = platform(BundleThread("overdue bundles", stalled = TimeUnit.MILLISECONDS.toNanos(300), limit = TimeUnit.MILLISECONDS.toNanos(1_500)))
        val host = TestHost(platform)
        platform.runOnBundleThread { work(3_000) }
        Thread.sleep(50)
        val ran = AtomicInteger()
        host.awaitCall("first") { ran.incrementAndGet() }
        val started = System.nanoTime()
        host.awaitCall("later") { ran.incrementAndGet() }
        val waited = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started)
        assertTrue(waited in 250..900, "waited $waited ms")
        platform.drain()
        assertEquals(0, ran.get())
        assertEquals(2, warnings.size, "$warnings")
        assertTrue(warnings[0].contains("first from ${Thread.currentThread().name} skipped: the bundle thread did not start it"), warnings[0])
        assertTrue(warnings[1].contains("later from ${Thread.currentThread().name} skipped after "), warnings[1])
        assertTrue(warnings[1].contains("still in the task that held an earlier call past 1500 ms"), warnings[1])
        host.awaitCall("after") { ran.incrementAndGet() }
        assertEquals(1, ran.get())
    }

    @Test
    fun `a call skipped at the limit after a backlog marks nothing, so the next call waits for the long task that ends it, and runs`() {
        val platform = platform(BundleThread("backlog bundles", stalled = TimeUnit.MILLISECONDS.toNanos(300), limit = TimeUnit.SECONDS.toNanos(1)))
        val host = TestHost(platform)
        // Short tasks for 0.8 s, then one of 0.8 s: the limit falls inside the long one, but the thread made progress.
        repeat(8) { platform.runOnBundleThread { work(100) } }
        platform.runOnBundleThread { work(800) }
        val ran = AtomicInteger()
        host.awaitCall("first") { ran.incrementAndGet() }
        host.awaitCall("next") { ran.incrementAndGet() }
        assertEquals(1, ran.get())
        assertEquals(1, warnings.size, "$warnings")
        assertTrue(warnings[0].contains("first from ${Thread.currentThread().name} skipped: the bundle thread did not start it"), warnings[0])
    }

    @Test
    fun `the bundle thread a platform does not make has no executor, and is never overdue`() {
        assertTrue(runCatching { BundleThread.unseen.executor }.isFailure)
        BundleThread.unseen.overdue(BundleThread.unseen.steps)
        assertTrue(!BundleThread.unseen.isOverdue)
    }

    @Test
    fun `a call that started finishes before its caller goes on, however long it takes`() {
        val finished = AtomicInteger()
        host.awaitCall("long") {
            Thread.sleep(1_500)
            finished.incrementAndGet()
        }
        assertEquals(1, finished.get())
    }

    @Test
    fun `a call from the bundle thread runs right away, and nothing runs once the bundle stopped`() {
        val ran = AtomicInteger()
        val done = CountDownLatch(1)
        platform.runOnBundleThread {
            host.awaitCall("inline") { ran.incrementAndGet() }
            done.countDown()
        }
        assertTrue(done.await(5, TimeUnit.SECONDS))
        host.close()
        host.awaitCall("stopped") { ran.incrementAndGet() }
        assertEquals(1, ran.get())
    }

    /** Keeps the calling thread working, never parked, for [millis]: as JS does on the bundle thread. */
    private fun work(millis: Long) {
        val until = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(millis)
        while (System.nanoTime() < until) Thread.onSpinWait()
    }

    /** What [Host.await] logs: a call from another thread that waits long, or is skipped. */
    private val awaits = Regex("""^\[test] .+ from .+ (has waited|skipped)""")

    private fun platform(bundleThread: BundleThread) = TestPlatform(bundleThread).also { platforms.add(it) }

    private inner class TestHost(platform: TestPlatform) : Host("test", platform, logger) {
        override val gameTime: Long? get() = null
    }

    /** A platform with a bundle thread of its own, made as the Minestom runtime makes its own. */
    private class TestPlatform(override val bundleThread: BundleThread) : Platform<Host> {
        private val executor = bundleThread.executor

        override val bundleThreadName = "test thread"
        override val callBudget = 10L

        override val bundleClassLoader: ClassLoader get() = javaClass.classLoader
        override fun host(id: String) = error("not used")
        override fun log(message: String, failure: Boolean) {}
        override fun isBundleThread() = bundleThread.isCurrent()
        override fun waitsFor(type: Class<*>) = true

        override fun runOnBundleThread(task: () -> Unit) = executor.execute { task() }

        /** Waits until every task queued so far ran. */
        fun drain() {
            val done = CountDownLatch(1)
            runOnBundleThread { done.countDown() }
            check(done.await(10, TimeUnit.SECONDS))
        }

        fun close() {
            executor.shutdownNow()
        }
    }
}
