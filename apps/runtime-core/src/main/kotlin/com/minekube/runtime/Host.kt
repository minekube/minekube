package com.minekube.runtime

import org.graalvm.polyglot.PolyglotException
import java.lang.management.ManagementFactory
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicInteger
import java.util.logging.Logger

/**
 * The base of what a platform adds next to its own API for one bundle: its id and revision, the
 * registrations it owns until it stops, and timed, failure-reporting calls into JS. Getters reach JS
 * as methods (`getId()`), since GraalJS exposes Kotlin properties as Java getters.
 */
abstract class Host(val id: String, private val platform: Platform<*>, private val logger: Logger) {
    var revision: String = "unloaded"
        internal set
    var previousState: String? = null
        internal set

    /**
     * The world's game time in ticks, the clock a server and its clients share: the server counts it
     * and sends it to every client, and all dimensions keep the same. Null while there is no world.
     */
    abstract val gameTime: Long?

    /** False once the bundle stopped: calls queued for it are dropped. */
    @Volatile
    internal var active = true
        private set

    private val owned = LinkedHashSet<Subscription>()
    private val timings = HashMap<String, Timing>()
    private val created = System.nanoTime()

    /** How long after a label's slow call is reported its repeats are counted rather than reported ([invoke]), in nanoseconds. */
    internal var repeats: Long = TimeUnit.SECONDS.toNanos(10)
    /** What players see in game of this bundle's failures; set by the bundle that made this host. */
    internal var notices: Notices? = null

    fun log(message: String) = logger.info("[$id] $message")

    /** Shows a bundle failure to developers: all of it in the log, its first line in game. */
    fun report(message: String) {
        platform.log("$id: $message", true)
        notices?.failed(id, "$id: $message")
    }

    /**
     * A short-lived JWT for [audience], signed by the connector with this instance's key and issued by its
     * network ([Instance]); null while the instance belongs to no network.
     */
    fun instanceToken(audience: String): String? = Instance.token(audience)

    /**
     * Which managed instance this is, as the API last said (`Self`): JSON with `name`, `generation`, `definition` and
     * `input`; null for a joined instance or one in no network.
     */
    fun instanceSelf(): String? = Instance.self()

    /**
     * The network this instance is in now, as its connector knows it: the one its tokens and API requests are for. Null
     * while it is in none, or its connector reads a file instead of an API. Read again on each call: a rejoin changes it.
     */
    fun instanceNetwork(): String? = Instance.network()

    /**
     * Asks the Minekube API, through the connector, which signs it with the instance's key: `method` and `path` (with its
     * query) of the instances of this instance's own network, and a JSON `body` for `PUT` and `PATCH`. Null while the
     * instance belongs to no network. Throws with the connector's reason for any other request, which is never sent.
     * The answer completes on a connector thread; a JS `whenComplete` runs on the bundle thread ([Callbacks]).
     */
    fun apiRequest(method: String, path: String, body: String?): CompletableFuture<ApiAnswer>? = Instance.api(method, path, body)

    /** Registers what [release] undoes when the subscription closes or the bundle stops. */
    protected fun own(release: () -> Unit): Subscription = Subscription(release) { owned.remove(it) }.also(owned::add)

    /**
     * Calls into JS on the bundle thread, timed, with failures reported instead of thrown. A call over the platform's
     * budget ([Platform.callBudget]) is reported, on the thread as the platform names it ([Platform.bundleThreadName]),
     * with what explains it: the
     * label's first call in this revision (its code runs cold), the label's usual time, how much of it the thread spent
     * on the CPU (the rest it waited: for a lock, for I/O, or for a CPU, as on a throttled container), the garbage
     * collection pauses inside it, and the age of the revision, whose code runs cold for its first seconds.
     *
     * Repeats are counted, not reported one by one: for [repeats] after a label's slow call is reported, two more of the
     * label are, then only one that is the longest yet, and the label's next call after that says how many more there
     * were. A slow call now and then is reported each time; a burst, as a large render's slices on a busy machine, is a
     * few lines, its longest among them.
     */
    protected fun invoke(label: String, call: () -> Unit) {
        val paused = gcPauses()
        val cpuStarted = cpuNanos()
        val started = System.nanoTime()
        try {
            call()
        } catch (failure: PolyglotException) {
            reportError(label, failure)
        } catch (failure: IllegalStateException) {
            reportError(label, failure)
        }
        val ended = System.nanoTime()
        val millis = (ended - started) / 1_000_000.0
        val timing = timings.getOrPut(label, ::Timing)
        timing.counted(ended, repeats)?.let { (count, longest) ->
            logger.warning("[$id] $label took over ${platform.callBudget} ms $count more times in the ${TimeUnit.NANOSECONDS.toSeconds(repeats)} s after it was reported, at most ${format(longest)} ms")
        }
        if (millis > platform.callBudget && !timing.counts(millis, ended, repeats)) {
            val facts = buildList {
                val usual = timing.usual()
                when {
                    timing.calls == 0L -> add("first call in this revision, cold")
                    usual != null -> add(if (usual < 0.1) "usually under 0.1 ms" else "usually ${format(usual)} ms")
                }
                val cpuEnded = cpuNanos()
                if (cpuStarted != null && cpuEnded != null) add("${format((cpuEnded - cpuStarted) / 1_000_000.0)} ms of it on the CPU")
                val gc = gcPauses() - paused
                if (gc > 0) add("$gc ms of it garbage collection")
                val age = (started - created) / 1_000_000_000
                if (age < 30) add("revision $age s old")
            }
            logger.warning("[$id] $label took ${format(millis)} ms on the ${platform.bundleThreadName}${if (facts.isEmpty()) "" else " (${facts.joinToString("; ")})"}")
        }
        timing.add(millis)
    }

    internal fun isBundleThread(): Boolean = platform.isBundleThread()

    /** Whether calls into JS through [type] from other threads wait for the bundle thread even without a result ([Platform.waitsFor]). */
    internal fun waitsFor(type: Class<*>): Boolean = platform.waitsFor(type)

    /** Runs [task] on the bundle thread: right away when already on it, else queued. */
    internal fun later(task: () -> Unit) = if (platform.isBundleThread()) task() else platform.runOnBundleThread(task)

    /** Calls into JS like [invoke] on the bundle thread: right away on it, queued from any other thread, dropped once the bundle stopped. */
    internal fun queue(label: String, call: () -> Unit) = later { if (active) invoke(label, call) }

    /**
     * Runs [call] on the bundle thread and returns its result. From another thread it waits up to a second,
     * then fails; the bundle thread itself never waits, so it cannot deadlock on its own call.
     */
    internal fun <T> call(label: String, call: () -> T): T {
        if (platform.isBundleThread()) return call()
        check(active) { "$label called after $id stopped" }
        val result = CompletableFuture<T>()
        platform.runOnBundleThread {
            when {
                result.isDone -> {}
                !active -> result.completeExceptionally(IllegalStateException("$label called after $id stopped"))
                else -> try {
                    result.complete(call())
                } catch (failure: Throwable) {
                    result.completeExceptionally(failure)
                }
            }
        }
        return try {
            result.get(1, TimeUnit.SECONDS)
        } catch (_: TimeoutException) {
            result.cancel(false)
            throw IllegalStateException("$label from ${Thread.currentThread().name} waited over a second for the bundle thread")
        } catch (failure: ExecutionException) {
            throw failure.cause ?: failure
        }
    }

    /**
     * Calls into JS like [invoke] on the bundle thread and waits until the call ran, for a caller that goes on with what
     * it did. It waits while the bundle thread makes progress ([BundleThread]: it runs, or started or finished a task
     * since the last look, every 100 ms), so a backlog (chunks generated in parallel) or one long task delays the caller
     * but loses nothing. A call the bundle thread has not started is skipped, never half run, once the thread made no
     * progress for [BundleThread.stalled] (a second): parked in one task, maybe waiting for the caller (`join` on a chunk
     * the call generates). The caller warns once, with where the bundle thread is, after [BundleThread.slow] (5 s), and
     * skips a call not started yet after [BundleThread.limit] (30 s), so a stuck bundle cannot hold a server thread
     * forever. When one task held it all that time, the thread neither starting nor finishing one while it waited, later
     * calls skip after [BundleThread.stalled] instead of waiting 30 s each while that task still runs
     * ([BundleThread.isOverdue]); a backlog that took as long marks nothing. Once started, the call finishes before the
     * caller goes on. Dropped once the bundle stopped.
     */
    protected fun await(label: String, call: () -> Unit) {
        if (platform.isBundleThread()) return invoke(label, call)
        if (!active) return
        val state = AtomicInteger(PENDING)
        val done = CountDownLatch(1)
        platform.runOnBundleThread {
            if (state.compareAndSet(PENDING, RUNNING)) {
                try {
                    if (active) invoke(label, call)
                } finally {
                    done.countDown()
                }
            }
        }
        val bundle = platform.bundleThread ?: BundleThread.unseen
        val caller = Thread.currentThread().name
        val started = System.nanoTime()
        // The steps when the call was queued: still the same at the limit, one task held the thread all the wait.
        val queued = bundle.steps
        var steps = queued
        // Since when the bundle thread made no progress; null while it makes some.
        var stalledSince: Long? = null
        var warned = false
        while (!done.await(100, TimeUnit.MILLISECONDS)) {
            val now = System.nanoTime()
            if (bundle.running || bundle.steps != steps) {
                steps = bundle.steps
                stalledSince = null
            } else {
                val since = stalledSince ?: now.also { stalledSince = it }
                // About: it may have stopped up to a look (100 ms) before this one saw it.
                if (now - since > bundle.stalled && state.compareAndSet(PENDING, SKIPPED)) {
                    warn("$label from $caller skipped: the bundle thread made no progress for about ${millis(now - since)} ms while it waited, at ${bundle.where()}")
                    return
                }
            }
            if (bundle.isOverdue && now - started > bundle.stalled && state.compareAndSet(PENDING, SKIPPED)) {
                warn("$label from $caller skipped after ${millis(now - started)} ms: the bundle thread is still in the task that held an earlier call past ${millis(bundle.limit)} ms, at ${bundle.where()}")
                return
            }
            if (now - started > bundle.limit && state.compareAndSet(PENDING, SKIPPED)) {
                if (bundle.steps == queued) bundle.overdue(queued)
                warn("$label from $caller skipped: the bundle thread did not start it in ${millis(now - started)} ms, at ${bundle.where()}")
                return
            }
            if (!warned && now - started > bundle.slow) {
                warned = true
                warn("$label from $caller has waited ${millis(now - started)} ms for the bundle thread, at ${bundle.where()}")
            }
        }
    }

    private fun millis(nanos: Long) = TimeUnit.NANOSECONDS.toMillis(nanos)

    internal fun awaitCall(label: String, call: () -> Unit) = await(label, call)

    protected fun warn(message: String) = logger.warning("[$id] $message")

    /** Every failure in the log; in game, [Notices] keeps repeats from spamming chat. */
    private fun reportError(label: String, failure: Exception) {
        logger.warning("[$id] $label failed: ${failure.message}")
        notices?.failed(id, "$id: $label failed: ${reason(failure)}")
    }

    /** Called after everything the bundle owned is released, when the bundle stops. */
    protected open fun closed() {}

    internal fun close() {
        active = false
        owned.toList().forEach(Subscription::close)
        owned.clear()
        closed()
    }
}

// The states of a call [Host.await] waits for: taken by the bundle thread or given up by the caller, never both.
private const val PENDING = 0
private const val RUNNING = 1
private const val SKIPPED = 2

/** The recent durations of one kind of call, for its usual time: the median of the last 32. */
private class Timing {
    private val recent = DoubleArray(32)
    var calls = 0L
        private set

    fun add(millis: Double) {
        recent[(calls % recent.size).toInt()] = millis
        calls++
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
}

private fun format(millis: Double) = "%.1f".format(millis)

// Stop-the-world pauses only: beans of concurrent collector work (G1's and ZGC's cycles) run beside the call.
private val pauseCollectors = ManagementFactory.getGarbageCollectorMXBeans().filter { "Concurrent" !in it.name && "Cycles" !in it.name }

/** Milliseconds the JVM spent in garbage collection pauses since it started. */
private fun gcPauses(): Long = pauseCollectors.sumOf { maxOf(it.collectionTime, 0) }

private val threads = ManagementFactory.getThreadMXBean().takeIf { it.isCurrentThreadCpuTimeSupported && it.isThreadCpuTimeEnabled }

/** The CPU time the current thread has used, in nanoseconds; null where the JVM does not measure it. */
private fun cpuNanos(): Long? = threads?.currentThreadCpuTime?.takeIf { it >= 0 }

/** A registration the runtime releases when its owner closes it or the bundle stops. */
class Subscription internal constructor(private val release: () -> Unit, private val forget: (Subscription) -> Unit) {
    private var open = true

    fun close() {
        if (!open) return
        open = false
        forget(this)
        release()
    }
}
