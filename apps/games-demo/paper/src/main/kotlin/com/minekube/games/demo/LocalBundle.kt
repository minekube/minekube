package com.minekube.games.demo

import com.google.gson.JsonObject
import com.google.gson.JsonParser
import org.graalvm.polyglot.Context
import org.graalvm.polyglot.HostAccess
import org.graalvm.polyglot.ResourceLimits
import org.graalvm.polyglot.Source
import org.graalvm.polyglot.Value
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.attribute.BasicFileAttributes
import java.nio.file.attribute.FileTime
import java.security.MessageDigest
import java.util.HexFormat
import java.util.concurrent.atomic.AtomicBoolean
import java.util.logging.Logger

/** One synchronous JavaScript context per configured server. The game receives data, not JVM objects. */
internal class LocalBundle(private val path: Path, private val logger: Logger) : AutoCloseable {
    private data class FileVersion(val modified: FileTime, val size: Long, val key: Any?)

    private class Loaded(val revision: String, val context: Context, val handle: Value) : AutoCloseable {
        override fun close() = context.close()
    }

    private val loading = AtomicBoolean()
    private var lastAttempt: FileVersion? = null
    private var pending: Loaded? = null
    private var active: Loaded? = null
    private var closed = false

    fun refresh() {
        if (!loading.compareAndSet(false, true)) return
        try {
            if (!Files.isRegularFile(path)) return
            val attrs = Files.readAttributes(path, BasicFileAttributes::class.java)
            val version = FileVersion(attrs.lastModifiedTime(), attrs.size(), attrs.fileKey())
            if (version == lastAttempt) return
            lastAttempt = version
            val bytes = Files.newInputStream(path).use { it.readNBytes(MAX_BYTES + 1) }
            require(bytes.size <= MAX_BYTES) { "Local bundle exceeds $MAX_BYTES bytes" }
            val revision = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes))
            val bundle = load(revision, bytes.toString(Charsets.UTF_8))
            val retired = synchronized(this) {
                if (closed) bundle else pending.also { pending = bundle }
            }
            retired?.close()
        } catch (error: Exception) {
            logger.warning("Rejected local game bundle: ${error.message}")
        } finally {
            loading.set(false)
        }
    }

    // Called only on the server thread. Reading and evaluating the file happens during refresh.
    fun handle(tag: String, facts: Map<String, Boolean>): LocalDecision {
        val next = synchronized(this) { pending.also { pending = null } }
        if (next != null) {
            if (next.revision == active?.revision) {
                next.close()
            } else {
                active?.close()
                active = next
                logger.info("Activated local game revision ${next.revision}")
            }
        }
        val bundle = active ?: return LocalDecision()
        val event = JsonObject().apply {
            addProperty("_tag", tag)
            facts.forEach { (name, value) -> addProperty(name, value) }
        }
        return try {
            bundle.context.resetLimits()
            val result = bundle.handle.execute(event.toString())
            require(result.isString) { "Local handler must return a decision synchronously" }
            val json = JsonParser.parseString(result.asString()).asJsonObject
            LocalEvents.decision.validate(json)
            GameContract.json.fromJson(json, LocalDecision::class.java)
        } catch (error: Exception) {
            logger.warning("Local game bundle disabled after $tag: ${error.message}")
            active = null
            bundle.close()
            LocalDecision()
        }
    }

    override fun close() {
        val staged = synchronized(this) {
            closed = true
            pending.also { pending = null }
        }
        staged?.close()
        active?.close()
        active = null
    }

    private fun load(revision: String, source: String): Loaded {
        val limits = ResourceLimits.newBuilder().statementLimit(150_000, null).build()
        val context = Context.newBuilder("js")
            .allowHostAccess(HostAccess.NONE)
            .allowHostClassLookup { false }
            .allowCreateThread(false)
            .resourceLimits(limits)
            .option("engine.WarnInterpreterOnly", "false")
            .build()
        try {
            context.eval(Source.newBuilder("js", source, path.fileName.toString()).buildLiteral())
            val handle = context.getBindings("js").getMember("minekubeHandleLocalEvent")
            require(handle?.canExecute() == true) { "Local bundle is missing minekubeHandleLocalEvent" }
            return Loaded(revision, context, handle)
        } catch (failed: Exception) {
            context.close()
            throw failed
        }
    }

    private companion object {
        const val MAX_BYTES = 2 * 1024 * 1024
    }
}
