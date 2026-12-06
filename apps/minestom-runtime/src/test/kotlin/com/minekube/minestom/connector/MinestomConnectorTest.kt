package com.minekube.minestom.connector

import net.kyori.adventure.text.Component
import net.minestom.server.Auth
import net.minestom.server.MinecraftServer
import net.minestom.server.event.server.ServerListPingEvent
import net.minestom.server.ping.Status
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.InputStream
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
import kotlin.test.assertTrue

/**
 * The connector on Minestom, with Minestom's own networking, the real native library and a real relay
 * (`minekube-relay`, reading a directory file): a player's status ping reaches Minestom through the relay, and
 * Minestom sees the player's address, not the connector's loopback connection.
 */
class MinestomConnectorTest {
    private val scratch: Path = Files.createTempDirectory("minestom-connector-test")
    private val logger = Logger.getLogger("MinestomConnectorTest")
    private val playerPort = freePort()
    private val relayPort = freePort()
    private val serverPort = freePort()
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
        scratch.toFile().deleteRecursively()
    }

    @Test
    fun `a player pings Minestom through the relay and Minestom sees the player's address`() {
        val server = MinecraftServer.init(Auth.Offline())
        // The address of each ping's connection, as Minestom has it, in the answer.
        MinecraftServer.getGlobalEventHandler().addListener(ServerListPingEvent::class.java) { event ->
            event.status = Status.builder(event.status).description(Component.text("from ${event.connection?.remoteAddress}")).build()
        }
        server.start(InetSocketAddress("127.0.0.1", serverPort))
        try {
            Files.writeString(
                scratch.resolve("connector.json"),
                """{"network": "test", "relays": ["http://127.0.0.1:$relayPort"], "directory": {"file": "directory.json"}}""",
            )
            val connector = checkNotNull(MinestomConnector.startIfConfigured(scratch, logger)) { "the connector did not start" }
            connector.use {
                val instance = """{"id": "${connector.id}", "labels": {}, "online": true, "load": {"ready": true, "players": 0, "maxPlayers": 0}, "relay": "http://127.0.0.1:$relayPort/", "addrs": []}"""
                Files.writeString(
                    scratch.resolve("directory.json"),
                    """{"routes": {"test": {"network": "test", "instances": [$instance]}}, "peers": {"relays": ["$relayId"], "instances": []}}""",
                )
                // Until the connector is home on the relay, a player's stream finds nobody: the relay fails the ping or
                // answers it itself, saying no server is reachable. Only Minestom's own answer says where it came from.
                val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(20)
                var answer: Pair<InetSocketAddress, String>? = null
                while (answer == null) {
                    answer = runCatching { ping() }.getOrNull()?.takeIf { it.second.contains("from ") }
                    if (answer == null) {
                        check(System.nanoTime() < deadline) { "the connector was not reachable" }
                        Thread.sleep(200)
                    }
                }
                val (player, status) = answer
                assertTrue(status.contains("from ${player}"), "Minestom saw another address than the player's $player: $status")
                // Players who connect to Minestom itself keep their own address.
                val direct = ping(InetSocketAddress("127.0.0.1", serverPort))
                assertTrue(direct.second.contains("from ${direct.first}"), "a direct ping: ${direct.second}")
            }
            assertEquals(null, MinestomConnector.startIfConfigured(scratch.resolve("nothing"), logger))
        } finally {
            MinecraftServer.stopCleanly()
        }
    }

    /** A status ping at [address] (the relay unless named): the address it came from, and the answer's JSON. */
    private fun ping(address: InetSocketAddress = InetSocketAddress("127.0.0.1", playerPort)): Pair<InetSocketAddress, String> =
        Socket().use { socket ->
            socket.soTimeout = 3_000
            socket.connect(address, 3_000)
            val output = socket.getOutputStream()
            output.write(frame { body ->
                body.write(0)
                varint(body, 776)
                val host = "localhost".toByteArray()
                varint(body, host.size)
                body.write(host)
                body.write(25565 shr 8)
                body.write(25565 and 0xff)
                varint(body, 1)
            })
            output.write(frame { body -> body.write(0) })
            output.flush()
            val input = DataInputStream(socket.getInputStream())
            readVarint(input)
            check(readVarint(input) == 0) { "not a status response" }
            val json = ByteArray(readVarint(input))
            input.readFully(json)
            (socket.localSocketAddress as InetSocketAddress) to String(json)
        }

    private companion object {
        fun freePort(): Int = ServerSocket(0).use { it.localPort }

        fun frame(write: (ByteArrayOutputStream) -> Unit): ByteArray {
            val body = ByteArrayOutputStream().also(write)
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

        fun readVarint(input: InputStream): Int {
            var value = 0
            var shift = 0
            while (true) {
                val byte = input.read()
                check(byte >= 0) { "the stream ended" }
                value = value or (byte and 0x7f shl shift)
                if (byte and 0x80 == 0) return value
                shift += 7
            }
        }
    }
}
