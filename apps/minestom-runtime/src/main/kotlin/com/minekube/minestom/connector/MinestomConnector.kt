package com.minekube.minestom.connector

import com.minekube.connector.Connector
import com.minekube.connector.Dial
import com.minekube.connector.Load
import com.minekube.connector.Platform
import io.netty.bootstrap.Bootstrap
import io.netty.channel.ChannelFuture
import io.netty.channel.MultiThreadIoEventLoopGroup
import io.netty.channel.nio.NioIoHandler
import io.netty.channel.socket.nio.NioSocketChannel
import io.netty.util.concurrent.DefaultThreadFactory
import net.minestom.server.Git
import net.minestom.server.MinecraftServer
import java.net.Inet6Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.SocketAddress
import java.nio.file.Files
import java.nio.file.Path
import java.util.concurrent.ConcurrentHashMap
import java.util.logging.Logger

/**
 * Makes this Minestom server reachable through the connector. Minestom has its own networking, not Netty: it accepts
 * players on its server socket only, so each player stream becomes a loopback TCP connection to that socket, through
 * Minestom's own connection setup and nothing beside it. Minestom names a connection by the address it came from; its
 * `ConnectionFactory`, which Minestom offers for exactly this, gives the connection the player's address instead,
 * known by the local port the connector bound before it connected. A connection from anywhere else keeps its own.
 */
class MinestomConnector private constructor(directory: Path, config: Path, logger: Logger) : AutoCloseable {
    /** The player behind each loopback connection the connector opened, by its local address, until Minestom takes it. */
    private val players = ConcurrentHashMap<SocketAddress, InetSocketAddress>()
    private val group: MultiThreadIoEventLoopGroup
    private val connector: Connector

    init {
        val server = MinecraftServer.getServer()
        val listening = server.socketAddress() as? InetSocketAddress
            ?: error("The connector reaches Minestom over TCP; it listens on ${server.socketAddress()}")
        val target = InetSocketAddress(reachable(listening.address), server.port)
        group = MultiThreadIoEventLoopGroup(0, DefaultThreadFactory("Minekube Connector", true), NioIoHandler.newFactory())
        val accepted = server.connectionFactory()
        server.setConnectionFactory { channel, remote, read, write -> accepted.create(channel, players.remove(remote) ?: remote, read, write) }
        connector = try {
            val platform = Platform("minestom", Git.version()) { Load(true, MinecraftServer.getConnectionManager().onlinePlayerCount, 0) }
            Connector.start(directory, Files.readString(config), platform, Dial { bootstrap, client -> dial(bootstrap, target, client) }, group, logger)
        } catch (failure: Exception) {
            server.setConnectionFactory(accepted)
            group.shutdownGracefully()
            throw failure
        }
        logger.info("Connector started: instance ${connector.id}")
    }

    /**
     * A TCP connection to Minestom at [target] for a player at [client]: bound first, so Minestom's connection factory
     * finds the player by the bound address once Minestom accepts it.
     */
    private fun dial(bootstrap: Bootstrap, target: InetSocketAddress, client: InetSocketAddress): ChannelFuture {
        val registered = bootstrap.channel(NioSocketChannel::class.java).register()
        val channel = registered.channel()
        val connected = channel.newPromise()
        fun failed(cause: Throwable) {
            channel.close()
            connected.setFailure(cause)
        }
        registered.addListener { register ->
            if (!register.isSuccess) return@addListener failed(register.cause())
            channel.bind(InetSocketAddress(target.address, 0)).addListener { bind ->
                if (!bind.isSuccess) return@addListener failed(bind.cause())
                val local = channel.localAddress()
                players[local] = client
                // Only this channel's entry: once it closed, its port may already be another's.
                channel.closeFuture().addListener { players.remove(local, client) }
                channel.connect(target).addListener { connect -> if (connect.isSuccess) connected.setSuccess() else failed(connect.cause()) }
            }
        }
        return connected
    }

    /** The connector's instance id, its public key. */
    val id: String get() = connector.id

    override fun close() {
        connector.close()
        group.shutdownGracefully().syncUninterruptibly()
    }

    companion object {
        /**
         * Where to reach a server listening on [address]: the address itself, or loopback of the same family where it
         * listens on every address (`0.0.0.0` takes IPv4 connections only).
         */
        private fun reachable(address: InetAddress): InetAddress = when {
            !address.isAnyLocalAddress -> address
            address is Inet6Address -> InetAddress.getByName("::1")
            else -> InetAddress.getByName("127.0.0.1")
        }

        /**
         * Starts the connector when `connector.json` is in [directory], once Minestom listens. Failing to start is
         * logged: the server runs on, reachable where it listens.
         */
        @JvmStatic
        fun startIfConfigured(directory: Path, logger: Logger): MinestomConnector? {
            val config = directory.resolve("connector.json")
            if (!Files.exists(config)) return null
            return try {
                MinestomConnector(directory, config, logger)
            } catch (failure: Exception) {
                logger.severe("The connector did not start: $failure")
                null
            }
        }
    }
}
