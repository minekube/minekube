package com.minekube.runtime

import org.graalvm.polyglot.Engine
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.attribute.FileTime
import java.security.MessageDigest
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

    /** Tells developers about installs, reloads, and failures. */
    fun notify(message: String, failure: Boolean)

    /** True on the one thread bundles run on, the platform's main thread. */
    fun isBundleThread(): Boolean

    /** Runs [task] on the bundle thread soon; called from any other thread. */
    fun runOnBundleThread(task: () -> Unit)

    /**
     * Whether a JS function or object handed to Java as [type] holds the thread that calls it until the call ran on the
     * bundle thread, also when it returns nothing ([Host.await]). Without, such a call is queued and returns at once.
     * For the platform's own interfaces whose effect its threads use as soon as the call returns, such as Minestom
     * filling a chunk with a `Generator`; never for the JDK's, such as a future's callback, which only notify.
     */
    fun waitsFor(type: Class<*>): Boolean = false

    /**
     * When the bundle thread last started or finished a task, as `System.nanoTime()`: a caller waiting for it
     * ([Host.await]) gives up only once that is a second ago. Only a platform that waits for calls ([waitsFor]) keeps it.
     */
    val bundleThreadSeen: Long get() = System.nanoTime()
}

/**
 * Hosts JS bundles from [directory]: each `<id>.js` is one installed bundle with its own context.
 * Changing the file swaps it in place, deleting it uninstalls it. The platform calls [sync] on its
 * main thread, which is the only thread bundles run on: [Callbacks] brings Java's calls into JS there.
 * Evaluating a bundle, which takes seconds for a large one on a small CPU, happens on a thread of its own
 * first; only starting it, and the swap, take the main thread, so players do not freeze while it loads.
 */
class Bundles<H : Host>(private val platform: Platform<H>, val directory: Path) : AutoCloseable {
    val engine: Engine = Engine.newBuilder("js").build()
    private val callbacks = Callbacks(platform.bundleClassLoader)
    private val bundles = mutableMapOf<String, Bundle<H>>()
    /** The revision each bundle is being evaluated at, on the main thread's side; a newer file or a delete replaces it. */
    private val loading = mutableMapOf<String, String>()
    private val loader = Executors.newSingleThreadExecutor { task -> Thread(task, "minekube-bundle-loader").apply { isDaemon = true } }
    @Volatile private var closed = false

    init {
        Files.createDirectories(directory)
    }

    fun sync() {
        val files = Files.list(directory).use { stream ->
            stream.filter { it.extension == "js" }.toList().associateBy { it.nameWithoutExtension }
        }
        loading.keys.retainAll(files.keys)
        for (id in bundles.keys - files.keys) {
            bundles.remove(id)?.stop()
            Instance.running(id, null)
            platform.notify("Uninstalled $id", false)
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
            loading[id] = revision
            val next = Bundle(platform, engine, callbacks, id, source, modified)
            val digest = digestOf(source)
            loader.execute {
                val failure = try {
                    next.load()
                    null
                } catch (failure: Exception) {
                    failure
                }
                platform.runOnBundleThread { install(id, next, digest, failure) }
            }
        }
    }

    /**
     * On the main thread, once [next] evaluated (or failed to): swaps it in, unless a newer file or a delete came since.
     * The connector reports [digest] as running once it started ([Instance.running]).
     */
    private fun install(id: String, next: Bundle<H>, digest: String, failure: Exception?) {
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
            platform.notify("$id: bundle rejected, keeping the previous revision. ${failure.message}", true)
            return
        }
        val state = current?.stop()
        bundles[id] = next
        try {
            next.start(state)
            Instance.running(id, digest)
            platform.notify("${if (current == null) "Installed" else "Reloaded"} $id (${next.revision})", false)
        } catch (failure: Exception) {
            Instance.running(id, null)
            platform.notify("$id: start failed. ${failure.message}", true)
        }
    }

    override fun close() {
        closed = true
        loader.shutdownNow()
        bundles.values.forEach(Bundle<H>::stop)
        bundles.keys.forEach { Instance.running(it, null) }
        bundles.clear()
        engine.close()
    }
}

/** The SHA-256 of a bundle's bytes, hex: its digest, as the API addresses it and the connector reports it. */
private fun digestOf(source: ByteArray): String = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(source))
