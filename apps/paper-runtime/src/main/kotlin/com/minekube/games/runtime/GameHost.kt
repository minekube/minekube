package com.minekube.games.runtime

import com.minekube.runtime.Host
import com.minekube.runtime.Subscription
import org.bukkit.Server
import org.bukkit.event.Event
import org.bukkit.event.EventPriority
import org.bukkit.event.HandlerList
import org.bukkit.event.Listener
import org.bukkit.plugin.Plugin
import org.graalvm.polyglot.Value
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

/**
 * What the Paper runtime adds next to the server's own API. Games call Paper directly; the host owns
 * what must be released when a game stops and keeps every JS call on the server thread.
 */
class GameHost internal constructor(private val runtime: MinekubeGames, id: String) : Host(id, runtime.logger, runtime::notify) {
    val plugin: Plugin get() = runtime
    val server: Server get() = runtime.server
    override val gameTime: Long? get() = runtime.server.worlds.firstOrNull()?.gameTime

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
            if (periodTicks <= 0) subscription.close()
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

    // JS contexts are single-threaded. Async events wait briefly for the server thread instead.
    private fun onServerThread(label: String, call: () -> Unit) {
        if (runtime.server.isPrimaryThread) return invoke(label, call)
        try {
            runtime.server.scheduler.callSyncMethod(runtime) { invoke(label, call) }.get(1, TimeUnit.SECONDS)
        } catch (_: TimeoutException) {
            warn("$label skipped: the main thread did not answer within a second")
        }
    }
}
