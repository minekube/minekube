package com.minekube.runtime

import jdk.jfr.Category
import jdk.jfr.Description
import jdk.jfr.Event
import jdk.jfr.Label
import jdk.jfr.Name
import jdk.jfr.Period
import jdk.jfr.StackTrace
import jdk.jfr.Threshold
import jdk.jfr.Timespan
import java.lang.management.ManagementFactory
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicLong

/**
 * One call into a bundle's JS on its thread ([Host.invoke]), in a JFR recording when one runs and the call took at
 * least a millisecond: its duration is the event's, the rest says which call it was. Calls under the threshold cost
 * the recording nothing, and with no recording running the event does nothing at all.
 */
@Name("minekube.BundleCall")
@Label("Bundle call")
@Category("Minekube")
@Description("A call into a bundle's JS on the bundle thread")
@Threshold("1 ms")
@StackTrace(false)
class BundleCallEvent : Event() {
    @JvmField @field:Label("Bundle") var bundle: String? = null
    @JvmField @field:Label("Revision") var revision: String? = null
    @JvmField @field:Label("Call") var call: String? = null
    @JvmField @field:Label("First call of this label in the revision") var cold: Boolean = false
    @JvmField @field:Label("Garbage collection pauses during the call") @field:Timespan(Timespan.MILLISECONDS) var gc: Long = 0
    @JvmField @field:Label("CPU time of the thread during the call") @field:Timespan(Timespan.NANOSECONDS) var cpu: Long = 0
    @JvmField @field:Label("Whether the CPU time was measured") var cpuMeasured: Boolean = false
}

/**
 * What each kind of call into a bundle added up to in the last period, of every call whatever its length (the
 * [BundleCallEvent] has only those over a millisecond): how many, their total time and the longest. Written once a
 * period for each label that ran ([BundleCalls.report]).
 */
@Name("minekube.BundleCallStats")
@Label("Bundle call statistics")
@Category("Minekube")
@Description("The calls into a bundle's JS of one kind in the last period")
@Period("1 s")
@StackTrace(false)
class BundleCallStatsEvent : Event() {
    @JvmField @field:Label("Bundle") var bundle: String? = null
    @JvmField @field:Label("Revision") var revision: String? = null
    @JvmField @field:Label("Call") var call: String? = null
    @JvmField @field:Label("Calls") var calls: Long = 0
    @JvmField @field:Label("Total time") @field:Timespan(Timespan.NANOSECONDS) var total: Long = 0
    @JvmField @field:Label("Longest call") @field:Timespan(Timespan.NANOSECONDS) var longest: Long = 0
}

/** The recent durations of one kind of call of one bundle, for its usual time (the median of the last 32), and what it added up to. */
internal class Timing(val host: Host, val label: String) {
    private val recent = DoubleArray(32)
    var calls = 0L
        private set

    /** Calls since the last one of a millisecond or more. */
    private var sinceSlow = Long.MAX_VALUE

    // What a period adds up to, while a recording asks for it ([BundleCalls.report] reads and clears them).
    private val periodCalls = AtomicLong()
    private val periodNanos = AtomicLong()
    private val periodLongest = AtomicLong()

    fun add(millis: Double) {
        recent[(calls % recent.size).toInt()] = millis
        calls++
        if (millis >= 1.0) sinceSlow = 0 else if (sinceSlow < Long.MAX_VALUE) sinceSlow++
    }

    /** When the slow call that opened the span of repeats ended, how many were reported in it and the longest; null before one is. */
    private var reportedAt: Long? = null
    private var reported = 0
    private var longestReported = 0.0
    private var counted = 0
    private var longestCounted = 0.0

    /**
     * Whether a slow call of [millis] that ended at [now] is counted rather than reported: within [span] of the one that
     * opened the span, after three reported in it, and no longer than any of them. One reported after the span starts
     * a new one.
     */
    fun counts(millis: Double, now: Long, span: Long): Boolean {
        val at = reportedAt
        if (at == null || now - at >= span) {
            reportedAt = now
            reported = 0
            longestReported = 0.0
        } else if (reported >= 3 && millis <= longestReported) {
            counted++
            longestCounted = maxOf(longestCounted, millis)
            return true
        }
        reported++
        longestReported = maxOf(longestReported, millis)
        return false
    }

    /** The slow calls counted, how many and the longest, once [span] passed since the reported one before them; then none. */
    fun counted(now: Long, span: Long): Pair<Int, Double>? {
        val at = reportedAt ?: return null
        if (counted == 0 || now - at < span) return null
        return (counted to longestCounted).also {
            counted = 0
            longestCounted = 0.0
            reportedAt = null
        }
    }

    /** The median of the recent calls, once there are enough to call it usual. */
    fun usual(): Double? {
        if (calls < 5) return null
        val sorted = recent.copyOf(minOf(calls, recent.size.toLong()).toInt()).sorted()
        return sorted[sorted.size / 2]
    }

    /**
     * Whether the next call of this kind may take long enough to be reported: it runs for the first times (cold code),
     * or one of the last 32 took a millisecond or more. The thread's CPU time is read around those calls only.
     */
    fun mayBeSlow() = calls < 5 || sinceSlow < recent.size

    fun count(nanos: Long) {
        periodCalls.incrementAndGet()
        periodNanos.addAndGet(nanos)
        periodLongest.accumulateAndGet(nanos, Math::max)
    }

    fun drain(): BundleCallStatsEvent? {
        val calls = periodCalls.getAndSet(0)
        if (calls == 0L) return null
        return BundleCallStatsEvent().also {
            it.bundle = host.id
            it.revision = host.revision
            it.call = label
            it.calls = calls
            it.total = periodNanos.getAndSet(0)
            it.longest = periodLongest.getAndSet(0)
        }
    }
}

/** The kinds of calls the bundles of this JVM made, for [BundleCallStatsEvent]. */
internal object BundleCalls {
    private val timings = CopyOnWriteArrayList<Timing>()

    fun add(timing: Timing) {
        timings.add(timing)
    }

    fun removeAll(host: Host) {
        timings.removeIf { it.host === host }
    }

    /** Writes one [BundleCallStatsEvent] for each kind of call that ran since the last report; JFR calls it once a period. */
    fun report() {
        for (timing in timings) timing.drain()?.commit()
    }
}

/** The CPU time of the calling thread, as [Host.invoke] reads it around a call. */
internal interface CpuClock {
    /**
     * The smallest step the clock moves in, in nanoseconds; null where the JVM does not measure it. Measured once, with
     * the clock itself: a sandbox may give it a resolution coarser than the calls it is read around.
     */
    val resolution: Long?

    /** The CPU time the current thread has used, in nanoseconds. */
    fun now(): Long
}

/**
 * The JVM's thread CPU clock. Its resolution depends on the platform: a Linux kernel counts in nanoseconds, but a
 * sandbox such as gVisor reports it in steps of 10 ms, which is no use for a call of 10 ms ([usable]).
 */
internal object ThreadClock : CpuClock {
    private val threads = ManagementFactory.getThreadMXBean().takeIf { it.isCurrentThreadCpuTimeSupported && it.isThreadCpuTimeEnabled }

    override fun now(): Long = threads?.currentThreadCpuTime ?: -1

    /** Measured at first use, which spins for at most [WITHIN_NANOS] and for as long as the clock stands still. */
    override val resolution: Long? by lazy { threads?.let { measure(::now) } }

    /** Whether a host said that the clock is too coarse, for the whole JVM. */
    val announceCoarse = java.util.concurrent.atomic.AtomicBoolean()

    /** The finest a clock may be to say how long a call of 10 ms ran on the CPU. */
    const val USABLE_NANOS = 1_000_000L

    private const val WITHIN_NANOS = 50_000_000L

    /**
     * The smallest of the first few steps [read] makes while the calling thread spins: the clock's resolution, or
     * [WITHIN_NANOS], more than any call is reported for, when it did not move in that time.
     */
    fun measure(read: () -> Long): Long {
        val deadline = System.nanoTime() + WITHIN_NANOS
        var last = read()
        var smallest = Long.MAX_VALUE
        var steps = 0
        while (steps < 3 && System.nanoTime() < deadline) {
            val value = read()
            if (value != last) {
                smallest = minOf(smallest, value - last)
                last = value
                steps++
            }
        }
        return if (steps >= 1) smallest else WITHIN_NANOS
    }
}

internal fun CpuClock.usable(): Boolean = (resolution ?: Long.MAX_VALUE) <= ThreadClock.USABLE_NANOS
