package com.minekube.minestom

import com.minekube.runtime.Host
import com.minekube.runtime.Subscription
import net.minestom.server.MinecraftServer
import net.minestom.server.ServerProcess
import net.minestom.server.command.builder.Command
import net.minestom.server.event.Event
import net.minestom.server.event.EventListener
import net.minestom.server.event.EventNode
import org.graalvm.polyglot.Value
import java.nio.file.Path
import java.util.concurrent.TimeUnit

/**
 * What the Minestom runtime adds next to Minestom's own API. Games call Minestom directly (`MinecraftServer`, the
 * process's managers, `Instance`s); the host owns what must be released when a bundle stops (listeners, commands,
 * tasks) and brings every call Minestom makes into JS onto the runtime's thread.
 */
class MinestomHost internal constructor(private val runtime: Minekube, id: String) : Host(id, runtime, runtime.logger) {
    /** The server: Minestom's managers for instances, events, commands, connections and the scheduler. */
    val process: ServerProcess get() = MinecraftServer.process()

    /** `minekube` in the server's directory: bundles, recordings, a bundle's own files. */
    val dataDirectory: Path get() = runtime.dataDirectory

    /** Minestom has no main world: each `Instance` keeps its own time. */
    override val gameTime: Long? get() = null

    // The bundle's listeners, a node of their own under Minestom's global one, released as one.
    private var events: EventNode<Event>? = null

    private fun events(): EventNode<Event> = events ?: EventNode.all("minekube:$id").also {
        events = it
        MinecraftServer.getGlobalEventHandler().addChild(it)
    }

    /**
     * Calls [handler] for each [eventClass] event until the subscription closes. Minestom fires events on the thread
     * of whatever caused them and continues once its listeners return, so the event waits for the handler on the
     * runtime's thread (up to a second): the handler can cancel it or set its results, such as the instance a player
     * spawns in.
     */
    fun listen(eventClass: String, handler: Value): Subscription {
        val type = Class.forName(eventClass, false, runtime.javaClass.classLoader)
        require(Event::class.java.isAssignableFrom(type)) { "$eventClass is not an event" }
        val label = type.simpleName
        val listener = EventListener.of(type.asSubclass(Event::class.java)) { event ->
            try {
                call(label) { invoke(label) { handler.executeVoid(event) } }
            } catch (failure: IllegalStateException) {
                warn("$label skipped: ${failure.message}")
            }
        }
        val node = events()
        node.addListener(listener)
        return own { node.removeListener(listener) }
    }

    /**
     * Registers [command] with Minestom's command manager until the subscription closes, and sends players their new
     * command list. Its executors and suggestions, JS functions, run on the runtime's thread.
     */
    fun register(command: Command): Subscription {
        val commands = MinecraftServer.getCommandManager()
        commands.register(command)
        refreshCommands()
        return own {
            commands.unregister(command)
            refreshCommands()
        }
    }

    /**
     * Runs [task] on the runtime's thread after [delayTicks], then every [periodTicks] when it is positive. A tick is
     * 50 ms, Minestom's default, so timers and `Schedule`s behave the same on every platform.
     */
    fun schedule(delayTicks: Long, periodTicks: Long, task: Value): Subscription {
        lateinit var subscription: Subscription
        val run = Runnable {
            if (periodTicks <= 0) subscription.close()
            invoke("scheduled task") { task.executeVoid() }
        }
        val scheduled = if (periodTicks > 0) {
            runtime.executor.scheduleAtFixedRate(run, delayTicks * TICK, periodTicks * TICK, TimeUnit.MILLISECONDS)
        } else {
            runtime.executor.schedule(run, delayTicks * TICK, TimeUnit.MILLISECONDS)
        }
        subscription = own { scheduled.cancel(false) }
        return subscription
    }

    override fun closed() {
        events?.let(MinecraftServer.getGlobalEventHandler()::removeChild)
        events = null
    }

    private fun refreshCommands() = MinecraftServer.getConnectionManager().onlinePlayers.forEach { it.refreshCommands() }

    private companion object {
        const val TICK = 50L
    }
}
