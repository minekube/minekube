package com.minekube.games.runtime

import net.kyori.adventure.text.format.NamedTextColor
import org.bukkit.Server
import org.bukkit.event.Event
import org.bukkit.event.EventPriority
import org.bukkit.event.HandlerList
import org.bukkit.event.Listener
import org.bukkit.plugin.Plugin
import org.graalvm.polyglot.PolyglotException
import org.graalvm.polyglot.Value
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

/**
 * The only API the runtime adds next to the server's own. Games call Paper directly; the host owns
 * what must be released when a game stops and keeps every JS call on the server thread.
 */
class GameHost internal constructor(private val runtime: MinekubeGames, val id: String) {
    val plugin: Plugin get() = runtime
    val server: Server get() = runtime.server
    var revision: String = "unloaded"
        internal set
    var previousState: String? = null
        internal set

    private val owned = LinkedHashSet<Subscription>()
    private var lastError = 0L
    private val warmed = HashSet<String>()

    /** Calls [handler] for each [eventClass] event on the server thread until the subscription closes. */
    fun listen(eventClass: String, priority: String, ignoreCancelled: Boolean, handler: Value): Subscription {
        val type = Class.forName(eventClass, false, runtime.javaClass.classLoader)
        require(Event::class.java.isAssignableFrom(type)) { "$eventClass is not an event" }
        val listener = object : Listener {}
        runtime.server.pluginManager.registerEvent(type.asSubclass(Event::class.java), listener,
            EventPriority.valueOf(priority), { _, event ->
                if (type.isInstance(event)) onServerThread(event.eventName) { handler.executeVoid(event) }
            }, runtime, ignoreCancelled)
        return own { HandlerList.unregisterAll(listener) }
    }

    /** Runs [task] after [delayTicks], then every [periodTicks] when it is positive. */
    fun schedule(delayTicks: Long, periodTicks: Long, task: Value): Subscription {
        lateinit var subscription: Subscription
        val run = Runnable {
            if (periodTicks <= 0) owned.remove(subscription)
            invoke("scheduled task") { task.executeVoid() }
        }
        val scheduled = if (periodTicks > 0) {
            runtime.server.scheduler.runTaskTimer(runtime, run, delayTicks, periodTicks)
        } else {
            runtime.server.scheduler.runTaskLater(runtime, run, delayTicks)
        }
        subscription = own { scheduled.cancel() }
        return subscription
    }

    fun log(message: String) = runtime.logger.info("[$id] $message")

    /** Shows a game failure to developers in chat and the server log. */
    fun report(message: String) = runtime.notify("$id: $message", NamedTextColor.RED)

    internal fun close() {
        owned.toList().forEach(Subscription::close)
        owned.clear()
    }

    private fun own(release: () -> Unit): Subscription = Subscription(release) { owned.remove(it) }.also(owned::add)

    // JS contexts are single-threaded. Async events wait briefly for the server thread instead.
    private fun onServerThread(label: String, call: () -> Unit) {
        if (runtime.server.isPrimaryThread) return invoke(label, call)
        try {
            runtime.server.scheduler.callSyncMethod(runtime) { invoke(label, call) }.get(1, TimeUnit.SECONDS)
        } catch (_: TimeoutException) {
            runtime.logger.warning("[$id] $label skipped: the server thread did not answer within a second")
        }
    }

    private fun invoke(label: String, call: () -> Unit) {
        val started = System.nanoTime()
        try {
            call()
        } catch (failure: PolyglotException) {
            reportError(label, failure)
        } catch (failure: IllegalStateException) {
            reportError(label, failure)
        }
        val millis = (System.nanoTime() - started) / 1_000_000.0
        // A revision's first call of each kind runs its code paths cold; say so instead of looking like a slow handler.
        val first = warmed.add(label)
        if (millis > 10) runtime.logger.warning("[$id] $label took ${"%.1f".format(millis)} ms on the server thread${if (first) " (first call, warming up)" else ""}")
    }

    private fun reportError(label: String, failure: Exception) {
        runtime.logger.warning("[$id] $label failed: ${failure.message}")
        val now = System.currentTimeMillis()
        if (now - lastError < 5_000) return
        lastError = now
        runtime.notify("$id: $label failed. ${failure.message}", NamedTextColor.RED)
    }
}

class Subscription internal constructor(private val release: () -> Unit, private val forget: (Subscription) -> Unit) {
    private var open = true

    fun close() {
        if (!open) return
        open = false
        forget(this)
        release()
    }
}
