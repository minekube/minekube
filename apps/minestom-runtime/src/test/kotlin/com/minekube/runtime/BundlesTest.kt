package com.minekube.runtime

import java.nio.file.Files
import java.time.Duration
import java.util.Collections
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock
import java.util.logging.Logger
import kotlin.concurrent.thread
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * When the bundles a platform found are done loading ([Bundles.pending]), which the Paper runtime waits for before its
 * connector says the server takes players; that a bundle whose context cannot be made is tried again, and that one
 * whose evaluation never ends is stopped and holds up no later revision.
 */
class BundlesTest {
    private val directory = Files.createTempDirectory("minekube-bundles")
    private val platform = TestPlatform()
    private val bundles = Bundles(platform, directory, Duration.ofSeconds(1))

    @AfterTest
    fun cleanUp() {
        platform.onThread { bundles.close() }
        platform.close()
        directory.toFile().deleteRecursively()
    }

    @Test
    fun `loads until every bundle it found started or was rejected`() {
        Files.writeString(directory.resolve("good.js"), "globalThis.minekubeBundle = { start() {}, stop() {} };")
        Files.writeString(directory.resolve("broken.js"), "throw new Error('broken at the top');")
        assertTrue(platform.onThread { bundles.sync(); bundles.pending().isNotEmpty() })
        eventually { !platform.onThread { bundles.pending().isNotEmpty() } }
        val notified = platform.notified.map { it.substringBefore(" (").substringBefore(",") }.toSet()
        assertEquals(setOf("Installed good", "broken: bundle rejected"), notified)
    }

    @Test
    fun `players see a rejected revision as a chat line and the fix as a recovery`() {
        val file = directory.resolve("game.js")
        Files.writeString(file, "throw new Error('broken at the top');")
        platform.onThread { bundles.sync() }
        eventually { platform.shown.isNotEmpty() }
        Files.writeString(file, "globalThis.minekubeBundle = { start() {}, stop() {} };")
        Files.setLastModifiedTime(file, java.nio.file.attribute.FileTime.fromMillis(System.currentTimeMillis() + 2_000))
        platform.onThread { bundles.sync() }
        eventually { platform.shown.size == 2 }
        val revision = platform.notified.last().substringAfter("(").substringBefore(")")
        assertTrue(platform.shown[0] is InGame.Chat && platform.shown[0].text.startsWith("✘ game failed to load: Error: broken at the top ("), "${platform.shown}")
        assertEquals(InGame.ActionBar("✔ game recovered · $revision"), platform.shown[1])
    }

    @Test
    fun `a notice that cannot be shown leaves the bundle running`() {
        platform.showFails = true
        Files.writeString(directory.resolve("game.js"), "globalThis.minekubeBundle = { start() {}, stop() {} };")
        platform.onThread { bundles.sync() }
        eventually { !platform.onThread { bundles.pending().isNotEmpty() } }
        assertTrue(platform.notified.any { it.startsWith("Installed game") }, "${platform.notified}")
        assertFalse(platform.notified.any { it.startsWith("game: start failed") }, "${platform.notified}")
        assertTrue(platform.notified.any { it.contains("nobody to show it to") }, "${platform.notified}")
    }

    @Test
    fun `a bundle whose context cannot be made is tried again at the next sync`() {
        platform.hostFails = true
        Files.writeString(directory.resolve("game.js"), "globalThis.minekubeBundle = { start() {}, stop() {} };")
        assertFailsWith<IllegalStateException> { platform.onThread { bundles.sync() } }
        assertFalse(platform.onThread { bundles.pending().isNotEmpty() })
        platform.hostFails = false
        platform.onThread { bundles.sync() }
        eventually { !platform.onThread { bundles.pending().isNotEmpty() } }
        assertTrue(platform.notified.any { it.startsWith("Installed game") }, "${platform.notified}")
    }

    @Test
    fun `an evaluation that never ends is stopped and holds up no later revision`() {
        val file = directory.resolve("game.js")
        Files.writeString(file, "for (;;) {}")
        platform.onThread { bundles.sync() }
        // The main thread syncs on, as a server's ticks do; one of them stops the evaluation once it is overdue.
        eventually { platform.onThread { bundles.sync() }; platform.notified.any { it.startsWith("game: bundle rejected") } }
        assertTrue(platform.notified.any { it.startsWith("game: evaluating revision") }, "${platform.notified}")
        Files.writeString(file, "globalThis.minekubeBundle = { start() {}, stop() {} };")
        Files.setLastModifiedTime(file, java.nio.file.attribute.FileTime.fromMillis(System.currentTimeMillis() + 2_000))
        platform.onThread { bundles.sync() }
        // In place of the rejected revision.
        eventually { platform.notified.any { it.startsWith("Reloaded game") } }
    }

    @Test
    fun `stopping an evaluation stuck in a Java call never holds up the main thread`() {
        // A lock the bundle waits for without heeding interrupts, as a call that waits for the main thread.
        held.lock()
        try {
            Files.writeString(directory.resolve("game.js"), "Java.type('com.minekube.runtime.BundlesTest').held.lock();")
            platform.onThread { bundles.sync() }
            // Past the limit, while the loader still waits in Java: every sync returns at once.
            repeat(10) {
                Thread.sleep(250)
                val started = System.nanoTime()
                platform.onThread { bundles.sync() }
                val took = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started)
                assertTrue(took < 500, "a sync took $took ms")
            }
            assertTrue(platform.notified.any { it.startsWith("game: evaluating revision") }, "${platform.notified}")
        } finally {
            held.unlock()
        }
        eventually { platform.notified.any { it.startsWith("game: bundle rejected") } }
    }

    private fun eventually(done: () -> Boolean) {
        val until = System.nanoTime() + TimeUnit.SECONDS.toNanos(20)
        while (!done()) {
            check(System.nanoTime() < until) { "never happened" }
            Thread.sleep(20)
        }
    }

    companion object {
        /** What the bundle of the stuck-evaluation test waits for. */
        @JvmField
        val held = ReentrantLock()
    }

    private class TestHost(id: String, platform: TestPlatform) : Host(id, platform, Logger.getLogger("BundlesTest")) {
        override val gameTime: Long? get() = null
    }

    /** A bundle thread of its own, as the server's main thread. */
    private class TestPlatform : Platform<TestHost> {
        private lateinit var thread: Thread
        private val executor = Executors.newSingleThreadExecutor { task -> thread(start = false, isDaemon = true) { task.run() }.also { thread = it } }
        private val messages: MutableList<String> = Collections.synchronizedList(mutableListOf())
        /** What it was told so far, a copy: the bundle thread adds to it meanwhile. */
        val notified: List<String> get() = synchronized(messages) { messages.toList() }
        @Volatile var hostFails = false

        override val bundleThreadName = "test thread"
        override val callBudget = 10L

        override val bundleClassLoader: ClassLoader get() = javaClass.classLoader
        override fun host(id: String): TestHost {
            check(!hostFails) { "no host for $id" }
            return TestHost(id, this)
        }
        override fun log(message: String, failure: Boolean) {
            messages += message
        }
        private val showing: MutableList<InGame> = Collections.synchronizedList(mutableListOf())
        /** What players saw so far, a copy. */
        val shown: List<InGame> get() = synchronized(showing) { showing.toList() }
        @Volatile var showFails = false
        override fun show(notice: InGame): Boolean {
            check(!showFails) { "nobody to show it to" }
            showing += notice
            return true
        }
        override fun isBundleThread() = ::thread.isInitialized && Thread.currentThread() === thread
        override fun runOnBundleThread(task: () -> Unit) = executor.execute(task)

        /** Runs [task] on the bundle thread and answers what it did, or throws what it threw. */
        fun <T> onThread(task: () -> T): T = try {
            executor.submit(task).get(20, TimeUnit.SECONDS)
        } catch (failure: ExecutionException) {
            throw failure.cause ?: failure
        }

        fun close() {
            executor.shutdownNow()
        }
    }
}
