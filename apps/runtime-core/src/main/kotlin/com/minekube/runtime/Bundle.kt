package com.minekube.runtime

import org.graalvm.polyglot.Context
import org.graalvm.polyglot.Engine
import org.graalvm.polyglot.Source
import org.graalvm.polyglot.Value
import java.net.URI
import java.nio.file.attribute.FileTime
import java.security.MessageDigest
import java.util.HexFormat

/** The URI of the source of revision [revision] of bundle [id]: `minekube:/<id>/<revision>.js`. */
internal fun sourceUri(id: String, revision: String): URI = URI("minekube", null, "/$id/$revision.js", null)

/** The bundle id and revision a [sourceUri] names, or null for any other URI. */
internal fun bundleOfSource(uri: URI?): Pair<String, String>? {
    if (uri == null || uri.scheme != "minekube") return null
    val parts = uri.path.removePrefix("/").split("/")
    if (parts.size != 2 || !parts[1].endsWith(".js")) return null
    return parts[0] to parts[1].removeSuffix(".js")
}

/** One installed bundle: its own JS context, its revision, and everything its host owns. */
internal class Bundle<H : Host>(
    private val platform: Platform<H>,
    engine: Engine,
    private val callbacks: Callbacks,
    private val notices: Notices,
    val id: String,
    private val source: ByteArray,
    var modified: FileTime,
) {
    val revision = revisionOf(source)
    // Development access: the bundle sees the platform's whole public API, exactly as a plugin or mod would.
    // Per-installation allowlists replace HostAccess.ALL before untrusted bundles run.
    private val context = Context.newBuilder("js")
        .engine(engine)
        .allowHostAccess(callbacks.access)
        .allowHostClassLookup { true }
        .hostClassLoader(platform.bundleClassLoader)
        .build()
    private val host = platform.host(id).also {
        it.notices = notices
        callbacks.register(context, it)
    }
    private var exported: Value? = null
    private var started = false
    /** Evaluates the bundle without starting it, so a broken build never replaces a running one. */
    fun load() {
        host.revision = revision
        val bindings = context.getBindings("js")
        bindings.putMember("__minekubeHost", host)
        // Named as the file is, for stack traces; its URI names the revision too, which a profile of a swap tells apart.
        context.eval(Source.newBuilder("js", source.toString(Charsets.UTF_8), "$id.js").uri(sourceUri(id, revision)).build())
        val bundle = bindings.getMember("minekubeBundle")
        require(bundle != null && bundle.canInvokeMember("start")) { "The bundle does not export start()" }
        // The first date or text formatted in the process loads ICU's tables, which took the hub's main thread
        // seconds in start(); here, off that thread, it costs nothing after the first bundle.
        context.eval("js", "new Intl.DateTimeFormat('en', { dateStyle: 'full', timeStyle: 'full' }).format(new Date()); 'Aa'.toLowerCase(); 'a'.localeCompare('b'); (1.5).toLocaleString()")
        exported = bundle
    }

    /** Stops an evaluation that runs on another thread now ([load]), which then fails; from any thread. */
    fun cancel() {
        context.close(true)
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
                platform.log("$id: stop failed. ${failure.message}", true)
                notices.failed(id, "$id failed to stop: ${reason(failure)}")
                null
            }
        } else null
        started = false
        host.close()
        callbacks.forget(context)
        context.close(true)
        return state
    }
}

/** A bundle's revision: the start of its content's SHA-256, the same for the same build. */
internal fun revisionOf(source: ByteArray): String =
    HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(source)).take(8)
