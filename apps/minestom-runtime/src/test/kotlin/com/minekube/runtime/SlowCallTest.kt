package com.minekube.runtime

import jdk.jfr.FlightRecorder
import jdk.jfr.Recording
import jdk.jfr.consumer.RecordingFile
import java.lang.management.ManagementFactory
import java.nio.file.Files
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

    @Test
    fun `a clock too coarse for a call of 10 ms is never read, and the warning says the CPU was not measured`() {
        // Said already, as the one note of the JVM: a warning is all this test looks at.
        ThreadClock.announceCoarse.set(true)
        val clock = CountingClock(resolution = 10_000_000)
        val coarse = TestHost(OnItsThread(budget = 10), clock)
        coarse.queue("busy") { Thread.sleep(30) }
        assertEquals(0, clock.reads)
        assertTrue(single().startsWith("[test] busy took ") && !single().contains("on the CPU") && single().contains("CPU not measured"), single())
    }

    @Test
    fun `the clock says once that it is too coarse, with its step`() {
        ThreadClock.announceCoarse.set(false)
        val infos = CopyOnWriteArrayList<String>()
        val noted = object : Handler() {
            override fun publish(record: LogRecord) {
                infos.add(record.message)
            }

            override fun flush() {}
            override fun close() {}
        }
        logger.addHandler(noted)
        logger.level = java.util.logging.Level.INFO
        try {
            val clock = CountingClock(resolution = 10_000_000)
            TestHost(OnItsThread(budget = 10), clock).queue("quick") {}
            TestHost(OnItsThread(budget = 10), clock).queue("quick") {}
        } finally {
            logger.removeHandler(noted)
        }
        assertEquals(1, infos.size, "$infos")
        assertTrue(infos[0].contains("steps of 10.0 ms") && infos[0].contains("CPU was not measured"), infos[0])
    }

    @Test
    fun `the clock's resolution is the step it moves in`() {
        assertEquals(10_000_000L, ThreadClock.measure { System.nanoTime() / 10_000_000 * 10_000_000 })
        assertTrue(ThreadClock.measure { System.nanoTime() } < ThreadClock.USABLE_NANOS)
        // A clock that never moves is no finer than the time spent waiting for it.
        assertTrue(ThreadClock.measure { 0 } > ThreadClock.USABLE_NANOS)
    }

    @Test
    fun `the CPU is read around the first calls of a label and the ones that took a millisecond, not the routine quick ones`() {
        val clock = CountingClock(resolution = 1)
        val counted = TestHost(OnItsThread(budget = 10), clock)
        repeat(40) { counted.queue("routine") {} }
        // Two reads for each of the first five calls would be wrong: the end is read only for a call that is reported.
        assertEquals(5, clock.reads)
        // A call nobody expected to be slow is reported all the same, without the CPU.
        counted.queue("routine") { Thread.sleep(30) }
        assertEquals(5, clock.reads)
        assertTrue(single().startsWith("[test] routine took ") && !single().contains("on the CPU"), single())
        // Now the label took long: its next calls are read.
        counted.queue("routine") {}
        assertEquals(6, clock.reads)
    }

    @Test
    fun `the calls of a recording are events, and a period of them adds up`() {
        FlightRecorder.register(BundleCallEvent::class.java)
        FlightRecorder.register(BundleCallStatsEvent::class.java)
        val file = Files.createTempFile("minekube-calls", ".jfr")
        try {
            Recording().use { recording ->
                recording.enable("minekube.BundleCall")
                recording.enable("minekube.BundleCallStats")
                recording.start()
                host.queue("slow") { work(3) }
                repeat(3) { host.queue("quick") {} }
                host.queue("slow") { work(2) }
                BundleCalls.report()
                recording.stop()
                recording.dump(file)
            }
            val events = RecordingFile.readAllEvents(file)
            val calls = events.filter { it.eventType.name == "minekube.BundleCall" }
            // Only the two over a millisecond, the first of them cold, with the CPU it used.
            assertEquals(listOf("slow", "slow"), calls.map { it.getString("call") })
            assertEquals(listOf(true, false), calls.map { it.getBoolean("cold") })
            assertTrue(calls.all { it.getString("bundle") == "test" && it.getBoolean("cpuMeasured") && it.getLong("cpu") >= 1_000_000 }, "$calls")
            assertTrue(calls.all { it.duration.toMillis() >= 1 }, "$calls")
            val stats = events.filter { it.eventType.name == "minekube.BundleCallStats" }.associateBy { it.getString("call") }
            assertEquals(2L, stats["slow"]?.getLong("calls"))
            assertEquals(3L, stats["quick"]?.getLong("calls"))
            assertTrue((stats["slow"]?.getLong("longest") ?: 0) >= 3_000_000, "$stats")
        } finally {
            Files.deleteIfExists(file)
        }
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

    private inner class TestHost(platform: Platform<*>, private val clock: CpuClock = ThreadClock) : Host("test", platform, logger) {
        override val gameTime: Long? get() = null
        override val cpuClock: CpuClock get() = clock
    }

    /** A clock that counts its reads, and moves 1 ms on each. */
    private class CountingClock(override val resolution: Long?) : CpuClock {
        var reads = 0
            private set
        private var time = 0L

        override fun now(): Long {
            reads++
            time += 1_000_000
            return time
        }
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
