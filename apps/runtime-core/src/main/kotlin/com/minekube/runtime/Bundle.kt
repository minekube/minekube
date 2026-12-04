package com.minekube.runtime

import org.graalvm.polyglot.Context
import org.graalvm.polyglot.Engine
import org.graalvm.polyglot.HostAccess
import org.graalvm.polyglot.Source
import org.graalvm.polyglot.Value
import java.nio.file.attribute.FileTime
import java.security.MessageDigest
import java.util.HexFormat

/** One installed bundle: its own JS context, its revision, and everything its host owns. */
internal class Bundle<H : Host>(
    private val platform: Platform<H>,
    engine: Engine,
    val id: String,
    private val source: ByteArray,
    var modified: FileTime,
) {
    val revision = revisionOf(source)
    // Development access: the bundle sees the platform's whole public API, exactly as a plugin or mod would.
    // Per-installation allowlists replace HostAccess.ALL before untrusted bundles run.
    private val context = Context.newBuilder("js")
        .engine(engine)
        .allowHostAccess(access)
        .allowHostClassLookup { true }
        .hostClassLoader(platform.bundleClassLoader)
        .build()
    private val host = platform.host(id)
    private var exported: Value? = null
    private var started = false
    /** Evaluates the bundle without starting it, so a broken build never replaces a running one. */
    fun load() {
        host.revision = revision
        val bindings = context.getBindings("js")
        bindings.putMember("__minekubeHost", host)
        context.eval(Source.newBuilder("js", source.toString(Charsets.UTF_8), "$id.js").build())
        val bundle = bindings.getMember("minekubeBundle")
        require(bundle != null && bundle.canInvokeMember("start")) { "The bundle does not export start()" }
        exported = bundle
    }

    fun start(previousState: String?) {
        host.previousState = previousState
        checkNotNull(exported).invokeMember("start")
        started = true
    }

    /** Stops the bundle and returns the state it hands to its next revision, if any. */
    fun stop(): String? {
        val state = if (started) {
            try {
                checkNotNull(exported).invokeMember("stop").takeIf(Value::isString)?.asString()
            } catch (failure: Exception) {
                platform.notify("$id: stop failed. ${failure.message}", true)
                null
            }
        } else null
        started = false
        host.close()
        context.close(true)
        return state
    }

    private companion object {
        // JS has one number type. Accept it wherever the API takes a float, as Java source would with a cast.
        val access: HostAccess = HostAccess.newBuilder(HostAccess.ALL)
            .targetTypeMapping(Number::class.java, Float::class.javaObjectType, { it is Double || it is Int || it is Long }) { it.toFloat() }
            .build()
    }
}

/** A bundle's revision: the start of its content's SHA-256, the same for the same build. */
internal fun revisionOf(source: ByteArray): String =
    HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(source)).take(8)
