package com.minekube.network.runtime

import com.minekube.runtime.Host
import com.minekube.runtime.Subscription
import com.mojang.brigadier.RedirectModifier
import com.mojang.brigadier.builder.RequiredArgumentBuilder
import com.mojang.brigadier.suggestion.SuggestionProvider
import com.mojang.brigadier.suggestion.Suggestions
import com.mojang.brigadier.tree.ArgumentCommandNode
import com.mojang.brigadier.tree.CommandNode
import com.mojang.brigadier.tree.RootCommandNode
import com.velocitypowered.api.command.BrigadierCommand
import com.velocitypowered.api.command.Command
import com.velocitypowered.api.command.CommandMeta
import com.velocitypowered.api.command.CommandSource
import com.velocitypowered.api.event.EventHandler
import com.velocitypowered.api.event.EventTask
import com.velocitypowered.api.event.PostOrder
import com.velocitypowered.api.proxy.ProxyServer
import com.velocitypowered.api.proxy.messages.ChannelIdentifier
import org.graalvm.polyglot.Value
import java.lang.reflect.InvocationTargetException
import java.lang.reflect.Method
import java.lang.reflect.Proxy
import java.util.IdentityHashMap
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import java.util.function.Predicate

/**
 * What the Velocity runtime adds next to the proxy's own API. Bundles call Velocity directly; the host
 * owns what must be released when a bundle stops (listeners, commands, channels, tasks) and brings
 * every call Velocity makes into JS onto the runtime's thread.
 */
class NetworkHost internal constructor(private val runtime: MinekubeNetwork, id: String) : Host(id, runtime.logger, runtime::notify) {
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
        var active = true
        val registered = object : EventHandler<Any> {
            override fun execute(event: Any) = error("Velocity calls executeAsync for handlers that have it")

            override fun executeAsync(event: Any): EventTask = EventTask.withContinuation { continuation ->
                runtime.execute {
                    try {
                        if (active) invoke(label) { handler.executeVoid(event) }
                    } finally {
                        continuation.resume()
                    }
                }
            }
        }
        runtime.proxy.eventManager.register(runtime.plugin, type, PostOrder.valueOf(order), registered)
        return own {
            active = false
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
     * Registers [command] under [meta]'s aliases until the subscription closes. Velocity runs commands,
     * their requirements and suggestions on its own threads; the host registers a copy whose every call
     * runs on the runtime's thread: a Brigadier command's whole node tree, or any other kind's methods.
     */
    fun register(meta: CommandMeta, command: Command): Subscription {
        val manager = runtime.proxy.commandManager
        val aliases = meta.aliases.toList()
        val label = "command /${aliases.first()}"
        val copies = IdentityHashMap<CommandNode<CommandSource>, CommandNode<CommandSource>>()
        val onThread = when (command) {
            is BrigadierCommand -> BrigadierCommand(copy(command.node, label, copies) as com.mojang.brigadier.tree.LiteralCommandNode<CommandSource>)
            else -> proxied(command, label)
        }
        val owned = manager.metaBuilder(aliases.first())
            .aliases(*aliases.drop(1).toTypedArray())
            .apply { meta.hints.forEach { hint(copy(it, label, copies)) } }
            .plugin(runtime.plugin)
            .build()
        manager.register(owned, onThread)
        return own { manager.unregister(owned) }
    }

    /** Registers [channel] for plugin messages until the subscription closes; `PluginMessageEvent` delivers them. */
    fun channel(channel: ChannelIdentifier): Subscription {
        runtime.proxy.channelRegistrar.register(channel)
        return own { runtime.proxy.channelRegistrar.unregister(channel) }
    }

    /**
     * Calls [callback] with the value or failure of [future] on the runtime's thread, unless the bundle
     * stopped first. Velocity completes its futures (connection requests, event results) on its own threads.
     */
    fun await(future: CompletableFuture<*>, callback: Value): Subscription {
        var active = true
        val subscription = own { active = false }
        future.whenComplete { value, failure ->
            runtime.execute {
                if (!active) return@execute
                subscription.close()
                invoke("future") { callback.executeVoid(value, failure) }
            }
        }
        return subscription
    }

    /** Calls into JS on the runtime's thread, waiting for the result, which is [fallback] when the call fails. */
    private fun <T> onThread(label: String, fallback: T, call: () -> T): T = runtime.call(label, fallback) {
        var result = fallback
        invoke(label) { result = call() }
        result
    }

    /** A copy of [node] and the nodes below it whose requirements, commands, redirects and suggestions run on the runtime's thread. */
    private fun copy(
        node: CommandNode<CommandSource>,
        label: String,
        copies: IdentityHashMap<CommandNode<CommandSource>, CommandNode<CommandSource>>,
    ): CommandNode<CommandSource> {
        // The dispatcher's root (a redirect to "any command") stays as it is.
        if (node is RootCommandNode<*>) return node
        copies[node]?.let { return it }
        val builder = node.createBuilder()
        val requirement = node.requirement
        builder.requires(Predicate { source -> onThread(label, false) { requirement.test(source) } })
        node.command?.let { command -> builder.executes { context -> onThread(label, 0) { command.run(context) } } }
        node.redirect?.let { target ->
            val modifier = node.redirectModifier
            val onThreadModifier = modifier?.let { RedirectModifier<CommandSource> { context -> onThread(label, emptyList()) { it.apply(context) } } }
            builder.forward(copy(target, label, copies), onThreadModifier, node.isFork)
        }
        if (node is ArgumentCommandNode<CommandSource, *>) {
            node.customSuggestions?.let { suggestions ->
                @Suppress("UNCHECKED_CAST")
                (builder as RequiredArgumentBuilder<CommandSource, *>).suggests(SuggestionProvider { context, suggestionsBuilder ->
                    onThread(label, Suggestions.empty()) { suggestions.getSuggestions(context, suggestionsBuilder) }
                })
            }
        }
        val copied = builder.build()
        copies[node] = copied
        for (child in node.children) copied.addChild(copy(child, label, copies))
        return copied
    }

    /** [command] behind a proxy of its interfaces whose every call runs on the runtime's thread. */
    private fun proxied(command: Command, label: String): Command {
        val interfaces = generateSequence<Class<*>>(command.javaClass) { it.superclass }
            .flatMap { it.interfaces.asSequence() }
            .filter { Command::class.java.isAssignableFrom(it) }
            .distinct()
            .toList()
        return Proxy.newProxyInstance(runtime.javaClass.classLoader, interfaces.toTypedArray()) { _, method, args ->
            val arguments = args ?: emptyArray()
            if (method.declaringClass == Any::class.java) return@newProxyInstance method.invoke(command, *arguments)
            onThread(label, fallback(method)) {
                try {
                    method.invoke(command, *arguments)
                } catch (failure: InvocationTargetException) {
                    throw failure.targetException
                }
            }
        } as Command
    }

    private fun fallback(method: Method): Any? = when (method.returnType) {
        java.lang.Boolean.TYPE -> false
        Integer.TYPE -> 0
        List::class.java -> emptyList<String>()
        CompletableFuture::class.java -> CompletableFuture.completedFuture(emptyList<String>())
        else -> null
    }

    private companion object {
        const val TICK = 50L
    }
}
