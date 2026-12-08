package com.minekube.connector

import io.netty.bootstrap.ServerBootstrap
import io.netty.channel.Channel
import io.netty.channel.ChannelHandlerContext
import io.netty.channel.ChannelInboundHandlerAdapter
import io.netty.channel.ChannelInitializer
import io.netty.channel.MultiThreadIoEventLoopGroup
import io.netty.channel.local.LocalAddress
import io.netty.channel.local.LocalIoHandler
import java.io.ByteArrayOutputStream
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.file.Files
import java.nio.file.Path
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.logging.Logger
import kotlin.concurrent.thread
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

/**
 * The connector's JVM side with the real native library: players connect through a real relay
 * (`minekube-relay`, reading a directory file) to a platform that echoes what they send.
 */
class ConnectorTest {
    private val scratch: Path = Files.createTempDirectory("connector-test")
    private val logger = Logger.getLogger("ConnectorTest")
    private val group = MultiThreadIoEventLoopGroup(2, LocalIoHandler.newFactory())
    private val playerPort = freePort()
    private val relayPort = freePort()
    private val relay: Process
    private val relayId: String

    init {
        Files.writeString(scratch.resolve("directory.json"), "{}")
        relay = ProcessBuilder(
            System.getProperty("minekube.relay"),
            "--listen", "127.0.0.1:$playerPort",
            "--relay-listen", "127.0.0.1:$relayPort",
            "--key", scratch.resolve("relay.key").toString(),
            "--directory-file", scratch.resolve("directory.json").toString(),
            "--default-network", "test",
        ).redirectErrorStream(true).start()
        val started = CountDownLatch(1)
        var id = ""
        thread(isDaemon = true) {
            relay.inputStream.bufferedReader().forEachLine { line ->
                Regex("relay started.* id=([0-9a-f]{64})").find(line)?.let {
                    id = it.groupValues[1]
                    started.countDown()
                }
            }
        }
        check(started.await(20, TimeUnit.SECONDS)) { "the relay did not start" }
        relayId = id
    }

    @AfterTest
    fun cleanUp() {
        relay.destroy()
        relay.waitFor(5, TimeUnit.SECONDS)
        group.shutdownGracefully(0, 1, TimeUnit.SECONDS).syncUninterruptibly()
        scratch.toFile().deleteRecursively()
    }

    @Test
    fun `stops while players are connected and sending`() {
        val platform = echoServer()
        repeat(3) { round ->
            val connector = start(platform)
            val players = List(50) { Player() }
            players.forEach { assertTrue(it.answered.await(20, TimeUnit.SECONDS), "round $round: a player got no answer") }
            assertEquals(50, connector.sessionCount)

            connector.close()

            assertEquals(0, connector.sessionCount)
            players.forEach { assertTrue(it.ended.await(10, TimeUnit.SECONDS), "round $round: a player stayed connected") }
            assertFailsWith<IllegalStateException> { connector.id }
            connector.close()
        }
    }

    private fun start(platform: Channel): Connector {
        val config = """{"network": "test", "relays": ["http://127.0.0.1:$relayPort"], "directory": {"file": "directory.json"}}"""
        val connector = Connector.start(scratch, config, Platform("test", "0") { Load(true, 0, 0) }, Dial.local(platform.localAddress()), group, logger)
        val instance = """{"id": "${connector.id}", "labels": {}, "online": true, "load": {"ready": true, "players": 0, "maxPlayers": 0}, "relay": "http://127.0.0.1:$relayPort/", "addrs": []}"""
        Files.writeString(
            scratch.resolve("directory.json"),
            """{"routes": {"test": {"network": "test", "instances": [$instance]}}, "peers": {"relays": ["$relayId"], "instances": []}}""",
        )
        // Until the connector is home on the relay, a player's stream finds nobody.
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(20)
        while (true) {
            val probe = Player()
            if (probe.answered.await(2, TimeUnit.SECONDS)) {
                probe.leave()
                while (connector.sessionCount > 0 && System.nanoTime() < deadline) Thread.sleep(10)
                return connector
            }
            probe.leave()
            check(System.nanoTime() < deadline) { "the connector was not reachable" }
        }
    }

    /** The platform: every player's bytes come straight back. */
    private fun echoServer(): Channel = ServerBootstrap()
        .group(group)
        .channel(PlayerServerChannel::class.java)
        .childHandler(object : ChannelInitializer<Channel>() {
            override fun initChannel(channel: Channel) {
                channel.pipeline().addLast(object : ChannelInboundHandlerAdapter() {
                    override fun channelRead(ctx: ChannelHandlerContext, message: Any) {
                        ctx.writeAndFlush(message)
                    }
                })
            }
        })
        .localAddress(LocalAddress.ANY)
        .bind()
        .syncUninterruptibly()
        .channel()

    /** A player that joins through the relay and sends a little every few milliseconds until it is cut off. */
    private inner class Player {
        val answered = CountDownLatch(1)
        val ended = CountDownLatch(1)
        private val socket = Socket().apply { connect(InetSocketAddress("127.0.0.1", playerPort), 5_000) }

        init {
            thread(isDaemon = true) {
                try {
                    val input = socket.getInputStream()
                    val buffer = ByteArray(4096)
                    while (input.read(buffer) >= 0) answered.countDown()
                } catch (_: Exception) {
                } finally {
                    ended.countDown()
                }
            }
            thread(isDaemon = true) {
                try {
                    val output = socket.getOutputStream()
                    output.write(handshake())
                    while (ended.count > 0) {
                        output.write(ByteArray(64) { it.toByte() })
                        output.flush()
                        Thread.sleep(2)
                    }
                } catch (_: Exception) {
                }
            }
        }

        fun leave() = socket.close()
    }

    private companion object {
        fun freePort(): Int = ServerSocket(0).use { it.localPort }

        /** A login handshake for `localhost`, framed. */
        fun handshake(): ByteArray {
            val body = ByteArrayOutputStream()
            body.write(0)
            varint(body, 772)
            val host = "localhost".toByteArray()
            varint(body, host.size)
            body.write(host)
            body.write(25565 shr 8)
            body.write(25565 and 0xff)
            varint(body, 2)
            val frame = ByteArrayOutputStream()
            varint(frame, body.size())
            body.writeTo(frame)
            return frame.toByteArray()
        }

        fun varint(out: ByteArrayOutputStream, value: Int) {
            var rest = value
            while (rest and 0x7f.inv() != 0) {
                out.write(rest and 0x7f or 0x80)
                rest = rest ushr 7
            }
            out.write(rest)
        }
    }
}
