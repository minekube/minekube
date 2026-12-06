package com.minekube.runtime

import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.logging.Logger
import kotlin.concurrent.thread
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * How a call from another thread waits for the bundle thread on a platform that waits for calls (`Host.await`, used by
 * the Minestom runtime): through a backlog, never half run, and not forever when the bundle thread stands still.
 */
class AwaitTest {
    private val platform = TestPlatform()
    private val host = TestHost(platform)

    @AfterTest
    fun cleanUp() = platform.close()

    @Test
    fun `a call waits through a backlog longer than a second and runs`() {
        // Twenty tasks of 100 ms ahead of it: two seconds in which the bundle thread keeps working.
        repeat(20) { platform.runOnBundleThread { Thread.sleep(100) } }
        val ran = AtomicInteger()
        host.awaitCall("backlog") { ran.incrementAndGet() }
        assertEquals(1, ran.get())
    }

    @Test
    fun `a call the bundle thread has not started is skipped once it did nothing for a second, and never runs after`() {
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

    private class TestHost(platform: TestPlatform) : Host("test", platform, Logger.getLogger("AwaitTest")) {
        override val gameTime: Long? get() = null
    }

    /** A bundle thread of its own, which marks when it starts and finishes a task as the Minestom runtime does. */
    private class TestPlatform : Platform<TestHost> {
        private lateinit var thread: Thread
        private val executor = Executors.newSingleThreadExecutor { task -> thread(start = false, isDaemon = true) { task.run() }.also { thread = it } }

        @Volatile
        override var bundleThreadSeen: Long = System.nanoTime()

        override val bundleClassLoader: ClassLoader get() = javaClass.classLoader
        override fun host(id: String) = error("not used")
        override fun notify(message: String, failure: Boolean) {}
        override fun isBundleThread() = ::thread.isInitialized && Thread.currentThread() === thread
        override fun waitsFor(type: Class<*>) = true

        override fun runOnBundleThread(task: () -> Unit) = executor.execute {
            bundleThreadSeen = System.nanoTime()
            try {
                task()
            } finally {
                bundleThreadSeen = System.nanoTime()
            }
        }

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
