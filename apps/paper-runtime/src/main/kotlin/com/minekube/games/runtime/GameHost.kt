package com.minekube.games.runtime

import com.minekube.runtime.Host
import com.minekube.runtime.Subscription
import org.bukkit.Server
import org.bukkit.command.Command
import org.bukkit.command.CommandSender
import org.bukkit.event.Event
import org.bukkit.event.EventPriority
import org.bukkit.event.HandlerList
import org.bukkit.event.Listener
import org.bukkit.plugin.Plugin
import org.graalvm.polyglot.Value

/**
 * What the Paper runtime adds next to the server's own API. Games call Paper directly; the host owns
 * what must be released when a game stops and keeps every JS call on the server thread.
 */
class GameHost internal constructor(private val runtime: MinekubeGames, id: String) : Host(id, runtime, runtime.logger) {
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

    /**
     * Makes `/[name]` a server command until the subscription closes, `/<game id>:[name]` too, and sends players
     * their new command list. Running it calls [execute] with the sender and the arguments; typing it calls
     * [suggest] with the arguments so far for an array of suggestions. Paper checks who may use a command off the
     * server thread, so the command is Java and calls into JS only to run and to suggest, on the server thread.
     */
    fun command(name: String, description: String, usage: String, aliases: Value, execute: Value, suggest: Value): Subscription {
        val label = "/$name"
        val command = object : Command(name, description, usage, strings(aliases)) {
            override fun execute(sender: CommandSender, commandLabel: String, args: Array<String>): Boolean {
                onServerThread(label) { execute.executeVoid(sender, args) }
                return true
            }

            override fun tabComplete(sender: CommandSender, alias: String, args: Array<String>): List<String> = try {
                call("$label suggestions") { strings(suggest.execute(sender, args)) }
            } catch (failure: IllegalStateException) {
                warn("$label suggestions skipped: ${failure.message}")
                emptyList()
            }
        }
        val commands = runtime.server.commandMap
        commands.register(id, command)
        runtime.server.onlinePlayers.forEach { it.updateCommands() }
        return own {
            command.unregister(commands)
            commands.knownCommands.values.removeIf { it === command }
            runtime.server.onlinePlayers.forEach { it.updateCommands() }
        }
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

    private fun strings(array: Value): List<String> = List(array.arraySize.toInt()) { array.getArrayElement(it.toLong()).asString() }

    // JS contexts are single-threaded. Async events wait briefly for the server thread instead, so handlers can still cancel them.
    private fun onServerThread(label: String, call: () -> Unit) {
        try {
            call(label) { invoke(label, call) }
        } catch (failure: IllegalStateException) {
            warn("$label skipped: ${failure.message}")
        }
    }
}
