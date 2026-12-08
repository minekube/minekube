package com.minekube.paper.connector

import com.minekube.connector.Connector
import com.minekube.connector.Dial
import com.minekube.connector.Load
import com.minekube.connector.Platform
import com.minekube.connector.PlayerServerChannel
import com.minekube.paper.ServerConnector
import io.netty.bootstrap.ServerBootstrap
import io.netty.channel.Channel
import io.netty.channel.ChannelFuture
import io.netty.channel.ChannelInitializer
import io.netty.channel.DefaultEventLoopGroup
import io.netty.channel.local.LocalAddress
import io.netty.util.concurrent.DefaultThreadFactory
import org.bukkit.plugin.Plugin
import java.lang.reflect.ParameterizedType
import java.nio.file.Files
import java.nio.file.Path

/**
 * Makes this Paper server reachable through the connector: a local server channel that runs the server's
 * own channel initializer (so ViaVersion and anything else hooked into it applies), and the connector
 * bridging each player stream to it. Compiled to Java 22, the first with FFM; the plugin loads it only
 * there.
 *
 * It starts before Paper loads its worlds, so the network's bundles arrive while it does, and says the server takes no
 * players until the plugin calls [listening]: once the server ticks and its bundles started.
 */
class PaperConnector(plugin: Plugin, config: Path) : ServerConnector {
    private val group = DefaultEventLoopGroup(0, DefaultThreadFactory("Minekube Connector Paper", true))
    private val serverChannel: Channel
    private val connector: Connector
    @Volatile private var listens = false

    init {
        val initChannel = ChannelInitializer::class.java.getDeclaredMethod("initChannel", Channel::class.java).apply { isAccessible = true }
        // Paper's, found on its listening channel when the first player comes: a player comes only once it takes them.
        val initializer = lazy(::serverInitializer)
        serverChannel = ServerBootstrap()
            .channel(PlayerServerChannel::class.java)
            .childHandler(object : ChannelInitializer<Channel>() {
                override fun initChannel(channel: Channel) {
                    initChannel.invoke(initializer.value, channel)
                }
            })
            .group(group)
            .localAddress(LocalAddress.ANY)
            .bind()
            .syncUninterruptibly()
            .channel()
        connector = try {
            // Read off the server thread: a size and a setting, which a report may see a moment late.
            val platform = Platform("paper", plugin.server.minecraftVersion) { Load(listens, plugin.server.onlinePlayers.size, plugin.server.maxPlayers) }
            Connector.start(plugin.dataFolder.toPath(), Files.readString(config), platform, Dial.local(serverChannel.localAddress()), group, plugin.logger)
        } catch (failure: Exception) {
            serverChannel.close()
            group.shutdownGracefully()
            throw failure
        }
        plugin.logger.info("Connector started: instance ${connector.id}")
    }

    override fun listening() {
        listens = true
        connector.report()
    }

    override fun close() {
        connector.close()
        serverChannel.close().syncUninterruptibly()
        group.shutdownGracefully()
    }

    private companion object {
        /** The initializer Paper gives every connection, found on its listening channel. */
        @Suppress("UNCHECKED_CAST")
        fun serverInitializer(): ChannelInitializer<Channel> {
            val minecraftServer = Class.forName("net.minecraft.server.MinecraftServer")
            val server = minecraftServer.getMethod("getServer").invoke(null)
            val listener = minecraftServer.methods
                .firstOrNull { it.parameterCount == 0 && it.returnType.simpleName == "ServerConnectionListener" }
                ?.invoke(server) ?: error("Paper's connection listener was not found")
            val channels = listener.javaClass.declaredFields
                .filter { field ->
                    val type = field.genericType
                    field.type == List::class.java && type is ParameterizedType && type.actualTypeArguments[0] == ChannelFuture::class.java
                }
                .flatMap { field -> (field.apply { isAccessible = true }.get(listener) as List<ChannelFuture>).toList() }
            for (future in channels) {
                val pipeline = future.channel().pipeline()
                for (name in pipeline.names()) {
                    val handler = pipeline.get(name) ?: continue
                    val child = handler.javaClass.declaredFields.firstOrNull { it.name == "childHandler" } ?: continue
                    return child.apply { isAccessible = true }.get(handler) as ChannelInitializer<Channel>
                }
            }
            error("Paper is not listening yet")
        }
    }
}
