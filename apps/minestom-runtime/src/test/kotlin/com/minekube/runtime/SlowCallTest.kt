package com.minekube.runtime

import java.lang.management.ManagementFactory
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.TimeUnit
import java.util.logging.Handler
import java.util.logging.LogRecord
import java.util.logging.Logger
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * The warning for a call into JS over 10 ms (`Host.invoke`): it names the thread as the platform does, and says how much
 * of the time the thread spent on the CPU, so a call that works long tells apart from one whose thread waited.
 */
class SlowCallTest {
    private val logger = Logger.getLogger("SlowCallTest")
    private val warnings = CopyOnWriteArrayList<String>()
    private val handler = object : Handler() {
        override fun publish(record: LogRecord) {
            warnings.add(record.message)
        }

        override fun flush() {}
        override fun close() {}
    }.also { logger.addHandler(it) }
    private val host = TestHost(OnItsThread(budget = 10))

    @AfterTest
    fun cleanUp() = logger.removeHandler(handler)

    @Test
    fun `a call that works long is reported on the platform's thread, nearly all of it on the CPU`() {
        host.queue("busy") { work(60) }
        val (took, cpu) = timesOf(single())
        assertTrue(single().startsWith("[test] busy took ") && single().contains(" ms on the bundle thread of the test ("), single())
        assertTrue(cpu >= 55, single())
        // The CPU clock is read just outside the wall clock's reads, and both are rounded to 0.1 ms.
        assertTrue(took + 1 >= cpu, single())
    }

    @Test
    fun `a call whose thread waits is reported with little of it on the CPU`() {
        host.queue("waiting") { Thread.sleep(60) }
        val (took, cpu) = timesOf(single())
        assertTrue(took >= 60, single())
        // Little: the call itself, and its code loaded cold.
        assertTrue(cpu <= took / 2, single())
    }

    @Test
    fun `a call under 10 ms is not reported`() {
        host.queue("quick") {}
        assertEquals(listOf(), warnings)
    }

    @Test
    fun `a call within the platform's budget is not reported, one over it is`() {
        val host = TestHost(OnItsThread(budget = 50))
        host.queue("within") { Thread.sleep(20) }
        assertEquals(listOf(), warnings)
        host.queue("over") { Thread.sleep(60) }
        assertTrue(single().startsWith("[test] over took "), single())
    }

    @Test
    fun `a burst of slow calls is three reports and the longest yet, the rest counted and said once the span passed`() {
        host.repeats = TimeUnit.SECONDS.toNanos(1)
        host.queue("slice") { Thread.sleep(100) }
        repeat(4) { host.queue("slice") { Thread.sleep(15) } }
        host.queue("slice") { Thread.sleep(300) }
        host.queue("slice") { Thread.sleep(15) }
        assertEquals(4, warnings.size, "$warnings")
        assertTrue(warnings[3].startsWith("[test] slice took 3"), warnings[3])
        Thread.sleep(1_000)
        host.queue("slice") {}
        assertEquals(5, warnings.size, "$warnings")
        assertTrue(Regex("""^\[test] slice took over 10 ms 3 more times in the 1 s after it was reported, at most \d+\.\d ms$""").matches(warnings[4]), warnings[4])
        // The span passed: the next slow call is reported again, whatever came before.
        host.queue("slice") { Thread.sleep(15) }
        assertEquals(6, warnings.size, "$warnings")
    }

    private fun single(): String {
        assertEquals(1, warnings.size, "$warnings")
        return warnings[0]
    }

    /** The call's time and its time on the CPU, in milliseconds, as the warning gives them. */
    private fun timesOf(warning: String): Pair<Double, Double> {
        val took = Regex("""took (\d+\.\d) ms""").find(warning)?.groupValues?.get(1)?.toDouble()
        val cpu = Regex("""(\d+\.\d) ms of it on the CPU""").find(warning)?.groupValues?.get(1)?.toDouble()
        assertTrue(took != null && cpu != null, warning)
        return took to cpu
    }

    /** Keeps the calling thread on the CPU until it used [millis] of it, however long a busy machine makes that take. */
    private fun work(millis: Long) {
        val threads = ManagementFactory.getThreadMXBean()
        val until = threads.currentThreadCpuTime + TimeUnit.MILLISECONDS.toNanos(millis)
        while (threads.currentThreadCpuTime < until) Thread.onSpinWait()
    }

    private inner class TestHost(platform: Platform<*>) : Host("test", platform, logger) {
        override val gameTime: Long? get() = null
    }

    /** A platform whose bundle thread is whichever thread calls: the test's. */
    private class OnItsThread(budget: Long) : Platform<Host> {
        override val bundleThreadName = "bundle thread of the test"
        override val callBudget = budget
        override val bundleClassLoader: ClassLoader get() = javaClass.classLoader
        override fun host(id: String) = error("not used")
        override fun log(message: String, failure: Boolean) {}
        override fun isBundleThread() = true
        override fun runOnBundleThread(task: () -> Unit) = task()
    }
}
