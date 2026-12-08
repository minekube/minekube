package com.minekube.runtime

import java.util.Collections
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.logging.Logger
import kotlin.concurrent.thread

/** A platform whose bundle thread is the caller's, for a host that needs no thread of its own. */
internal object OnItsThread : Platform<Host> {
    override val bundleThreadName = "bundle thread of the test"
    override val callBudget = 10L
    override val bundleClassLoader: ClassLoader get() = javaClass.classLoader
    override fun host(id: String) = error("not used")
    override fun log(message: String, failure: Boolean) {}
    override fun isBundleThread() = true
    override fun runOnBundleThread(task: () -> Unit) = task()
}

/** A platform with a bundle thread of its own, as the server's main thread, whose log a test reads. */
internal class ProfilingPlatform : Platform<ProfilingPlatform.TestHost> {
    private lateinit var thread: Thread
    private val executor = Executors.newSingleThreadExecutor { task -> thread(start = false, isDaemon = true) { task.run() }.also { thread = it } }
    private val messages: MutableList<String> = Collections.synchronizedList(mutableListOf())
    val notified: List<String> get() = synchronized(messages) { messages.toList() }

    override val bundleThreadName = "test thread"
    override val callBudget = 10L
    override val bundleClassLoader: ClassLoader get() = javaClass.classLoader
    override fun host(id: String) = TestHost(id, this)
    override fun log(message: String, failure: Boolean) {
        messages += message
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

    class TestHost(id: String, platform: ProfilingPlatform) : Host(id, platform, Logger.getLogger("ProfilingPlatform")) {
        override val gameTime: Long? get() = null
    }
}
