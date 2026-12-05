package com.minekube.network.runtime

import com.minekube.runtime.Host
import com.minekube.runtime.Subscription
import com.velocitypowered.api.command.Command
import com.velocitypowered.api.command.CommandMeta
import com.velocitypowered.api.event.EventHandler
import com.velocitypowered.api.event.EventTask
import com.velocitypowered.api.event.PostOrder
import com.velocitypowered.api.proxy.ProxyServer
import com.velocitypowered.api.proxy.messages.ChannelIdentifier
import org.graalvm.polyglot.Value
import java.util.concurrent.TimeUnit

/**
 * What the Velocity runtime adds next to the proxy's own API. Bundles call Velocity directly; the host
 * owns what must be released when a bundle stops (listeners, commands, channels, tasks). Every call
 * Velocity makes into JS runs on the runtime's thread: the host's own, and through the runtime core's
 * `Callbacks` every JS function or object Velocity was handed (commands, future callbacks, tasks).
 */
class NetworkHost internal constructor(private val runtime: MinekubeNetwork, id: String) : Host(id, runtime, runtime.logger) {
    val proxy: ProxyServer get() = runtime.proxy
    /** The plugin instance, for Velocity calls that take one. */
    val plugin: Any get() = runtime.plugin
    /** The plugin's data directory, `plugins/minekube-network`: bundles, recordings, a bundle's own files. */
    val dataDirectory: java.nio.file.Path get() = runtime.dataDirectory
    /** A proxy has no world and no ticks. */
    override val gameTime: Long? get() = null

    /**
     * Calls [handler] for each [eventClass] event, at Velocity's [order] (`FIRST` … `LAST`), until the
     * subscription closes. The event waits for the handler without holding Velocity's thread, so the
     * handler can change its result.
     */
    fun listen(eventClass: String, order: String, handler: Value): Subscription {
        @Suppress("UNCHECKED_CAST")
        val type = Class.forName(eventClass, false, runtime.javaClass.classLoader) as Class<Any>
        val label = type.simpleName
        var listening = true
        val registered = object : EventHandler<Any> {
            override fun execute(event: Any) = error("Velocity calls executeAsync for handlers that have it")

            override fun executeAsync(event: Any): EventTask = EventTask.withContinuation { continuation ->
                later {
                    try {
                        if (listening && active) invoke(label) { handler.executeVoid(event) }
                    } finally {
                        continuation.resume()
                    }
                }
            }
        }
        runtime.proxy.eventManager.register(runtime.plugin, type, PostOrder.valueOf(order), registered)
        return own {
            listening = false
            runtime.proxy.eventManager.unregister(runtime.plugin, registered)
        }
    }

    /**
     * Runs [task] on the runtime's thread after [delayTicks], then every [periodTicks] when it is positive.
     * A tick is 50 ms, as on a server, so timers and `Schedule`s behave the same everywhere.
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

    /**
     * Registers [command] under [meta]'s aliases, for this plugin, until the subscription closes. A command
     * written in JS (a Brigadier tree of JS functions, or a JS object) runs on the runtime's thread.
     */
    fun register(meta: CommandMeta, command: Command): Subscription {
        val manager = runtime.proxy.commandManager
        val aliases = meta.aliases.toList()
        val owned = manager.metaBuilder(aliases.first())
            .aliases(*aliases.drop(1).toTypedArray())
            .apply { meta.hints.forEach { hint(it) } }
            .plugin(runtime.plugin)
            .build()
        manager.register(owned, command)
        return own { manager.unregister(owned) }
    }

    /** Registers [channel] for plugin messages until the subscription closes; `PluginMessageEvent` delivers them. */
    fun channel(channel: ChannelIdentifier): Subscription {
        runtime.proxy.channelRegistrar.register(channel)
        return own { runtime.proxy.channelRegistrar.unregister(channel) }
    }

    private companion object {
        const val TICK = 50L
    }
}
