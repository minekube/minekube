package com.minekube.runtime

import org.graalvm.polyglot.Engine
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.attribute.FileTime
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
}

/**
 * Hosts JS bundles from [directory]: each `<id>.js` is one installed bundle with its own context.
 * Changing the file swaps it in place, deleting it uninstalls it. The platform calls [sync] on its
 * main thread, which is the only thread bundles run on: [Callbacks] brings Java's calls into JS there.
 */
class Bundles<H : Host>(private val platform: Platform<H>, val directory: Path) : AutoCloseable {
    val engine: Engine = Engine.newBuilder("js").build()
    private val callbacks = Callbacks(platform.bundleClassLoader)
    private val bundles = mutableMapOf<String, Bundle<H>>()

    init {
        Files.createDirectories(directory)
    }

    fun sync() {
        val files = Files.list(directory).use { stream ->
            stream.filter { it.extension == "js" }.toList().associateBy { it.nameWithoutExtension }
        }
        for (id in bundles.keys - files.keys) {
            bundles.remove(id)?.stop()
            platform.notify("Uninstalled $id", false)
        }
        for ((id, file) in files) {
            val modified = Files.getLastModifiedTime(file)
            val current = bundles[id]
            if (current?.modified == modified) continue
            val source = Files.readAllBytes(file)
            // Rewritten with the same content: nothing to reload.
            if (current?.revision == revisionOf(source)) {
                current.modified = modified
                continue
            }
            install(id, source, modified, current)
        }
    }

    private fun install(id: String, source: ByteArray, modified: FileTime, current: Bundle<H>?) {
        val next = Bundle(platform, engine, callbacks, id, source, modified)
        try {
            next.load()
        } catch (failure: Exception) {
            // Keep the running revision when the new bundle does not even evaluate.
            next.stop()
            bundles[id] = current ?: next
            current?.modified = modified
            platform.notify("$id: bundle rejected, keeping the previous revision. ${failure.message}", true)
            return
        }
        val state = current?.stop()
        bundles[id] = next
        try {
            next.start(state)
            platform.notify("${if (current == null) "Installed" else "Reloaded"} $id (${next.revision})", false)
        } catch (failure: Exception) {
            platform.notify("$id: start failed. ${failure.message}", true)
        }
    }

    override fun close() {
        bundles.values.forEach(Bundle<H>::stop)
        bundles.clear()
        engine.close()
    }
}
