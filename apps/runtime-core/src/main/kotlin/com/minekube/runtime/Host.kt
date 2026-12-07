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
     * Calls into JS on the platform's main thread, timed, with failures reported instead of thrown. A
     * call over 10 ms is reported with what explains it: the label's first call in this revision (its
     * code runs cold), the label's usual time, the garbage collection pauses inside it, and the age of
     * the revision, whose code runs cold for its first seconds.
     */
    protected fun invoke(label: String, call: () -> Unit) {
        val paused = gcPauses()
        val started = System.nanoTime()
        try {
            call()
        } catch (failure: PolyglotException) {
            reportError(label, failure)
        } catch (failure: IllegalStateException) {
            reportError(label, failure)
        }
        val millis = (System.nanoTime() - started) / 1_000_000.0
        val timing = timings.getOrPut(label, ::Timing)
        if (millis > 10) {
            val facts = buildList {
                val usual = timing.usual()
                when {
                    timing.calls == 0L -> add("first call in this revision, cold")
                    usual != null -> add(if (usual < 0.1) "usually under 0.1 ms" else "usually ${format(usual)} ms")
                }
                val gc = gcPauses() - paused
                if (gc > 0) add("$gc ms of it garbage collection")
                val age = (started - created) / 1_000_000_000
                if (age < 30) add("revision $age s old")
            }
            logger.warning("[$id] $label took ${format(millis)} ms on the main thread${if (facts.isEmpty()) "" else " (${facts.joinToString("; ")})"}")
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
     * it did. It waits as long as the bundle thread works through what is ahead of it, so a backlog (chunks generated
     * in parallel) delays the caller but loses nothing. A call the bundle thread has not started when it did nothing
     * for a second is skipped, never half run: the bundle thread may itself wait for the caller (`join` on a chunk the
     * call generates). Once started, the call finishes before the caller goes on. Dropped once the bundle stopped.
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
        while (!done.await(100, TimeUnit.MILLISECONDS)) {
            val idle = System.nanoTime() - platform.bundleThreadSeen > TimeUnit.SECONDS.toNanos(1)
            if (idle && state.compareAndSet(PENDING, SKIPPED)) {
                warn("$label from ${Thread.currentThread().name} skipped: the bundle thread did nothing for a second while it waited")
                return
            }
        }
    }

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
