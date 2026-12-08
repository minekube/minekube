package com.minekube.velocity.connector

import com.minekube.connector.Connector
import com.minekube.connector.Dial
import com.minekube.connector.Load
import com.minekube.connector.Platform
import com.minekube.connector.PlayerServerChannel
import com.velocitypowered.api.proxy.ProxyServer
import com.velocitypowered.api.proxy.server.ServerInfo
import io.netty.bootstrap.ServerBootstrap
import io.netty.channel.Channel
import io.netty.channel.ChannelInitializer
import io.netty.channel.ChannelOption
import io.netty.channel.IoEventLoop
import io.netty.channel.IoEventLoopGroup
import io.netty.channel.IoHandlerFactory
import io.netty.channel.MultiThreadIoEventLoopGroup
import io.netty.channel.SingleThreadIoEventLoop
import io.netty.channel.WriteBufferWaterMark
import io.netty.channel.local.LocalAddress
import io.netty.channel.local.LocalIoHandler
import io.netty.channel.nio.NioIoHandler
import io.netty.util.concurrent.DefaultThreadFactory
import java.net.InetSocketAddress
import java.nio.file.Files
import java.nio.file.Path
import java.util.concurrent.Executor
import java.util.function.Supplier
import java.util.logging.Logger

/**
 * Makes Velocity reachable through the connector, and its backends reachable by selector. Players get a
 * local channel set up by Velocity's current frontend initializer, on event loops that also take
 * Velocity's sockets, so its backend connections work as usual. Every server name the connector config
 * gives a selector is registered (again) at the connector's loopback port for it. From Connect's
 * `VelocityInjector`, without its add-ons.
 */
class VelocityConnector(proxy: ProxyServer, directory: Path, config: Path) : AutoCloseable {
    private val logger = Logger.getLogger("MinekubeConnector")
    private val boss: MultiThreadIoEventLoopGroup
    private val workers: MultiThreadIoEventLoopGroup
    private val sessions = MultiThreadIoEventLoopGroup(2, DefaultThreadFactory("Minekube Connector Session", true), LocalIoHandler.newFactory())
    private val serverChannel: Channel
    private val connector: Connector

    init {
        val connections = field(proxy, proxy.javaClass, "cm")
        val initializers = field(connections, connections.javaClass, "serverChannelInitializer") as Supplier<*>
        val writeMark = field(null, connections.javaClass, "SERVER_WRITE_MARK") as WriteBufferWaterMark
        val velocityWorkers = field(connections, connections.javaClass, "workerGroup") as IoEventLoopGroup
        val local = LocalIoHandler.newFactory()
        val socket = socketHandlerFactory()
        val both = IoHandlerFactory { executor -> IoHandlerWrapper(local.newHandler(executor), socket.newHandler(executor)) }
        boss = MultiThreadIoEventLoopGroup(1, DefaultThreadFactory("Minekube Connector Boss", true), local)
        // Each loop is a child of Velocity's worker group, so Velocity treats it as one of its own.
        workers = object : MultiThreadIoEventLoopGroup(0, DefaultThreadFactory("Minekube Connector Worker", true), both, velocityWorkers) {
            override fun newChild(executor: Executor, factory: IoHandlerFactory, vararg args: Any?): IoEventLoop =
                SingleThreadIoEventLoop(args[0] as IoEventLoopGroup, executor, factory)
        }
        val initChannel = ChannelInitializer::class.java.getDeclaredMethod("initChannel", Channel::class.java).apply { isAccessible = true }
        serverChannel = ServerBootstrap()
            .channel(PlayerServerChannel::class.java)
            // Velocity's current initializer for each connection: plugins may wrap it after this starts.
            .childHandler(object : ChannelInitializer<Channel>() {
                override fun initChannel(channel: Channel) {
                    initChannel.invoke(initializers.get(), channel)
                }
            })
            .group(boss, workers)
            .childOption(ChannelOption.WRITE_BUFFER_WATER_MARK, writeMark)
            .localAddress(LocalAddress.ANY)
            .bind()
            .syncUninterruptibly()
            .channel()
        connector = try {
            // No limit: Velocity's `show-max-players` is only the number the server list shows.
            val platform = Platform("velocity", proxy.version.version) { Load(true, proxy.playerCount, 0) }
            Connector.start(directory, Files.readString(config), platform, Dial.local(serverChannel.localAddress()), sessions, logger)
        } catch (failure: Exception) {
            shutdown()
            throw failure
        }
        for ((name, port) in connector.servers) {
            proxy.getServer(name).ifPresent { proxy.unregisterServer(it.serverInfo) }
            proxy.registerServer(ServerInfo(name, InetSocketAddress("127.0.0.1", port)))
            logger.info("Server $name goes through the connector (127.0.0.1:$port)")
        }
        logger.info("Connector started: instance ${connector.id}")
    }

    private fun shutdown() {
        serverChannel.close().syncUninterruptibly()
        boss.shutdownGracefully()
        workers.shutdownGracefully()
        sessions.shutdownGracefully()
    }

    override fun close() {
        connector.close()
        shutdown()
    }

    private companion object {
        /** The I/O handler of Velocity's transport (epoll, kqueue, io_uring or NIO). */
        @Suppress("UNCHECKED_CAST")
        fun socketHandlerFactory(): IoHandlerFactory = try {
            val transport = Class.forName("com.velocitypowered.proxy.network.TransportType")
            val best = transport.getMethod("bestType").invoke(null)
            (field(best, transport, "ioHandlerFactorySupplier") as Supplier<IoHandlerFactory>).get()
        } catch (_: ReflectiveOperationException) {
            NioIoHandler.newFactory()
        } catch (_: LinkageError) {
            NioIoHandler.newFactory()
        }

        fun field(owner: Any?, type: Class<*>, name: String): Any =
            type.getDeclaredField(name).apply { isAccessible = true }.get(owner)
    }
}
