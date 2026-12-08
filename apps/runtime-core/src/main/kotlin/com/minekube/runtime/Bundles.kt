package com.minekube.runtime

import org.graalvm.polyglot.Engine
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.attribute.FileTime
import java.security.MessageDigest
import java.time.Duration
import java.util.HexFormat
import java.util.concurrent.Executors
import kotlin.io.path.extension
import kotlin.io.path.nameWithoutExtension

/** What a platform (a Paper server, a Minecraft client) gives the bundle runtime. */
interface Platform<H : Host> {
    /** Loads the platform's classes for the bundles, as its own code sees them. */
    val bundleClassLoader: ClassLoader

    /** The host object a bundle with [id] sees as `__minekubeHost`. */
    fun host(id: String): H

    /** Writes a notice to the platform's log, where developers read every one in full. */
    fun log(message: String, failure: Boolean)

    /**
     * Shows [notice] in game ([Notices]) to the players who see notices: on a development instance ([Development])
     * every player, elsewhere those allowed `minekube.dev`. Called from any thread, never holding a lock of the
     * runtime; sends on the one players are sent to on the platform. Returns whether anyone sees it, or will once it
     * is sent: false while there is nobody to send it to, as before a server is up.
     */
    fun show(notice: InGame): Boolean = false

    /** True on the one thread bundles run on, the platform's main thread. */
    fun isBundleThread(): Boolean

    /** Runs [task] on the bundle thread soon; called from any other thread. */
    fun runOnBundleThread(task: () -> Unit)

    /**
     * The bundle thread as a slow call's warning names it (`took N ms on the <name>`): what a long call there holds up
     * depends on whose thread it is, the server's main thread, which runs its ticks, or one of the runtime's own.
     */
    val bundleThreadName: String

    /**
     * Milliseconds a call into JS may hold the bundle thread before it is reported as slow, by what the thread holds up:
     * on the server's main thread a share of the tick the server's own work needs too, on a thread of the runtime's own
     * what waits for it, for which a tick of delay goes unnoticed. Work that gives the thread back on purpose, as a
     * render in slices, keeps each slice under it, so it is not reported.
     */
    val callBudget: Long

    /**
     * Whether a JS function or object handed to Java as [type] holds the thread that calls it until the call ran on the
     * bundle thread, also when it returns nothing ([Host.await]). Without, such a call is queued and returns at once.
     * For the platform's own interfaces whose effect its threads use as soon as the call returns, such as Minestom
     * filling a chunk with a `Generator`; never for the JDK's, such as a future's callback, which only notify.
     */
    fun waitsFor(type: Class<*>): Boolean = false

    /**
     * The bundle thread as a caller waiting for it sees it ([Host.await]), on a platform that makes that thread and
     * waits for calls ([waitsFor]). Null elsewhere: a waiting caller then only warns after a while and gives up on a
     * call not started yet ([BundleThread.unseen]).
     */
    val bundleThread: BundleThread? get() = null
}

/**
 * Hosts JS bundles from [directory]: each `<id>.js` is one installed bundle with its own context.
 * Changing the file swaps it in place, deleting it uninstalls it. The platform calls [sync] on its
 * main thread, which is the only thread bundles run on: [Callbacks] brings Java's calls into JS there.
 * Evaluating a bundle, which takes seconds for a large one on a small CPU, happens on a thread of its own
 * first; only starting it, and the swap, take the main thread, so players do not freeze while it loads.
 * An evaluation that takes longer than [evaluationLimit], as top-level code that never returns, is stopped and its
 * revision rejected, so it holds up no later one.
 */
class Bundles<H : Host>(
    private val platform: Platform<H>,
    val directory: Path,
    private val evaluationLimit: Duration = Duration.ofSeconds(60),
    /** What players see in game of swaps and failures. */
    private val notices: Notices = Notices(platform),
) : AutoCloseable {
    val engine: Engine = Engine.newBuilder("js").build()
    /** The revision each bundle runs now, by id, as the profiler names the code it samples; written on the bundle thread, read on any. */
    @Volatile private var revisions: Map<String, String> = emptyMap()
    /** What a profile of this runtime is made of; its ring runs from the start when `MINEKUBE_PROFILE=ring`. */
    val profiler: Profiler = Profiler.fromEnvironment(engine, { revisions }) { platform.log(it, false) }
    /** The loopback endpoint of a development server, when its host gave a port and a token. */
    private val control: Control? = Control.fromEnvironment(profiler) { platform.log(it, false) }
    private val callbacks = Callbacks(platform.bundleClassLoader)
    private val bundles = mutableMapOf<String, Bundle<H>>()
    /** The revision each bundle is being evaluated at, on the main thread's side; a newer file or a delete replaces it. */
    private val loading = mutableMapOf<String, String>()
    private val loader = Executors.newSingleThreadExecutor { task -> Thread(task, "minekube-bundle-loader").apply { isDaemon = true } }
    @Volatile private var closed = false
    /** The evaluation on the loader thread now, if any. */
    @Volatile private var evaluating: Evaluation<H>? = null

    /**
     * The bundles that [sync] found and that still evaluate or wait to start (or to be rejected) on the main thread, by
     * id, at their revision. Read on the main thread, as [sync].
     */
    fun pending(): Map<String, String> = loading.toMap()

    init {
        Files.createDirectories(directory)
        // Measures the thread CPU clock once, here and not at the first call into a bundle: where the clock is coarse
        // (gVisor) that takes tens of milliseconds, which the bundle thread would spend as the server starts.
        loader.execute { ThreadClock.resolution }
    }

    fun sync() {
        notices.tick()
        stopOverdue()
        val files = Files.list(directory).use { stream ->
            stream.filter { it.extension == "js" }.toList().associateBy { it.nameWithoutExtension }
        }
        loading.keys.retainAll(files.keys)
        for (id in bundles.keys - files.keys) {
            bundles.remove(id)?.stop()
            publishRevisions()
            Instance.running(id, null)
            platform.log("Uninstalled $id", false)
            notices.swapped(id, "uninstalled")
        }
        for ((id, file) in files) {
            val modified = Files.getLastModifiedTime(file)
            val current = bundles[id]
            if (current?.modified == modified) continue
            val source = Files.readAllBytes(file)
            val revision = revisionOf(source)
            // Rewritten with the same content: nothing to reload.
            if (current?.revision == revision) {
                current.modified = modified
                loading.remove(id)
                continue
            }
            if (loading[id] == revision) continue
            // Marked as loading only once its context exists: a sync that fails to make one tries again next time.
            val next = Bundle(platform, engine, callbacks, notices, id, source, modified)
            loading[id] = revision
            val digest = digestOf(source)
            loader.execute {
                val evaluation = Evaluation(next, System.nanoTime())
                evaluating = evaluation
                // Any Throwable, an Error too: its revision is rejected and no longer loading.
                var failure = try {
                    next.load()
                    null
                } catch (failure: Throwable) {
                    failure
                }
                evaluating = null
                // Cancelled: whatever it threw, the reason is the time it took.
                if (!evaluation.finish()) failure = IllegalStateException("its evaluation took longer than ${evaluationLimit.seconds} s")
                platform.runOnBundleThread { install(id, next, digest, failure) }
            }
        }
    }

    /**
     * Stops the evaluation on the loader thread once it took longer than [evaluationLimit]: GraalJS cancels a context
     * closed from another thread while it runs, and its revision is rejected. The close runs on a thread of its own:
     * it waits until the loader leaves the context, which a Java call in progress (a `get()` on a future the main
     * thread would complete) may never do, so the main thread never waits for it.
     */
    private fun stopOverdue() {
        val evaluation = evaluating ?: return
        if (System.nanoTime() - evaluation.since < evaluationLimit.toNanos() || !evaluation.cancel()) return
        platform.log("${evaluation.bundle.id}: evaluating revision ${evaluation.bundle.revision} took longer than ${evaluationLimit.seconds} s, stopped", true)
        Thread(evaluation.bundle::cancel, "minekube-bundle-cancel").apply { isDaemon = true }.start()
    }

    /**
     * On the main thread, once [next] evaluated (or failed to): swaps it in, unless a newer file or a delete came since.
     * The connector reports [digest] as running once it started ([Instance.running]).
     */
    private fun install(id: String, next: Bundle<H>, digest: String, failure: Throwable?) {
        if (closed || loading[id] != next.revision) {
            next.stop()
            return
        }
        loading.remove(id)
        val current = bundles[id]
        if (failure != null) {
            // Keep the running revision when the new bundle does not even evaluate.
            next.stop()
            bundles[id] = current ?: next
            current?.modified = next.modified
            platform.log("$id: bundle rejected, keeping the previous revision. ${failure.message}", true)
            notices.failed(id, "$id failed to load: ${reason(failure)}")
            return
        }
        val state = current?.stop()
        bundles[id] = next
        publishRevisions()
        try {
            next.start(state)
        } catch (failure: Exception) {
            Instance.running(id, null)
            platform.log("$id: start failed. ${failure.message}", true)
            notices.failed(id, "$id failed to start: ${reason(failure)}")
            return
        }
        // Running now, whatever telling of it does.
        Instance.running(id, digest)
        platform.log("${if (current == null) "Installed" else "Reloaded"} $id (${next.revision})", false)
        notices.swapped(id, if (current == null) "installed" else "reloaded", next.revision)
    }

    private fun publishRevisions() {
        revisions = bundles.mapValues { it.value.revision }
    }

    override fun close() {
        closed = true
        control?.close()
        profiler.close()
        loader.shutdownNow()
        bundles.values.forEach(Bundle<H>::stop)
        bundles.keys.forEach { Instance.running(it, null) }
        bundles.clear()
        revisions = emptyMap()
        engine.close()
    }
}

/** One evaluation on the loader thread: it either finishes or is cancelled, never both. */
private class Evaluation<H : Host>(val bundle: Bundle<H>, val since: Long) {
    private var finished = false
    private var cancelled = false

    /** The evaluation returned; false when it was cancelled first, so its result does not count. */
    @Synchronized
    fun finish(): Boolean {
        finished = true
        return !cancelled
    }

    /** Whether to cancel it: only one that has not finished, and only once. */
    @Synchronized
    fun cancel(): Boolean {
        if (finished || cancelled) return false
        cancelled = true
        return true
    }
}

/** What a failure says, for a player: its message, else what it is. */
internal fun reason(failure: Throwable): String = failure.message?.takeIf(String::isNotBlank) ?: failure.javaClass.simpleName

/** The SHA-256 of a bundle's bytes, hex: its digest, as the API addresses it and the connector reports it. */
private fun digestOf(source: ByteArray): String = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(source))
