package com.minekube.games.runtime

import net.kyori.adventure.text.format.NamedTextColor
import org.graalvm.polyglot.Context
import org.graalvm.polyglot.Engine
import org.graalvm.polyglot.HostAccess
import org.graalvm.polyglot.Source
import org.graalvm.polyglot.Value
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.attribute.FileTime
import java.security.MessageDigest
import java.util.HexFormat

/** One installed game: its own JS context, its bundle revision, and everything it registered. */
internal class GameInstance(
    private val plugin: MinekubeGames,
    engine: Engine,
    val id: String,
    private val file: Path,
    var modified: FileTime,
) {
    // Development access: the game sees the whole public server API, exactly as a plugin would.
    // Per-installation allowlists replace HostAccess.ALL before untrusted games run.
    private val context = Context.newBuilder("js")
        .engine(engine)
        .allowHostAccess(access)
        .allowHostClassLookup { true }
        .hostClassLoader(plugin.javaClass.classLoader)
        .build()
    private val host = GameHost(plugin, id)
    private var game: Value? = null
    private var started = false
    var revision = "unloaded"
        private set

    /** Evaluates the bundle without starting it, so a broken build never replaces a running game. */
    fun load() {
        val bytes = Files.readAllBytes(file)
        revision = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes)).take(8)
        host.revision = revision
        val bindings = context.getBindings("js")
        bindings.putMember("__minekubeHost", host)
        context.eval(Source.newBuilder("js", bytes.toString(Charsets.UTF_8), "$id.js").build())
        val exported = bindings.getMember("minekubeGame")
        require(exported != null && exported.canInvokeMember("start")) { "The bundle does not define a game" }
        game = exported
    }

    fun start(previousState: String?) {
        host.previousState = previousState
        checkNotNull(game).invokeMember("start")
        started = true
    }

    /** Stops the game and returns the state it hands to its next revision, if any. */
    private companion object {
        // JS has one number type. Accept it wherever the API takes a float, as Java source would with a cast.
        val access: HostAccess = HostAccess.newBuilder(HostAccess.ALL)
            .targetTypeMapping(Number::class.java, Float::class.javaObjectType, { it is Double || it is Int || it is Long }) { it.toFloat() }
            .build()
    }

    fun stop(): String? {
        val state = if (started) {
            try {
                checkNotNull(game).invokeMember("stop").takeIf(Value::isString)?.asString()
            } catch (failure: Exception) {
                plugin.notify("$id: stop failed. ${failure.message}", NamedTextColor.RED)
                null
            }
        } else null
        started = false
        host.close()
        context.close(true)
        return state
    }
}
