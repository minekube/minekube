package com.minekube.runtime

import org.graalvm.polyglot.Engine
import java.net.Inet4Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.Socket
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/** What the profiler's endpoint answers, and above all whom it answers: the process that was given its token, from this machine, by its own address. */
class ControlTest {
    private val engine = Engine.newBuilder("js").build()
    private val profiler = Profiler(engine) { mapOf("game" to "abc12345") }
    private val token = "t".repeat(40)
    private val control = Control.open(profiler, 0, token)
    private val client = HttpClient.newHttpClient()

    @AfterTest
    fun cleanUp() {
        control.close()
        profiler.close()
        engine.close()
    }

    private fun url(path: String) = "http://127.0.0.1:${control.port}$path"

    private fun send(method: String, path: String, token: String? = this.token): HttpResponse<ByteArray> {
        val request = HttpRequest.newBuilder(java.net.URI(url(path))).method(method, HttpRequest.BodyPublishers.noBody())
        if (token != null) request.header("Authorization", "Bearer $token")
        return client.send(request.build(), HttpResponse.BodyHandlers.ofByteArray())
    }

    /** One request as bytes on a socket, since the HTTP client sets some headers itself: the status line's code. */
    private fun raw(headers: List<String>, version: String = "HTTP/1.1"): Int =
        Socket("127.0.0.1", control.port).use { socket ->
            socket.getOutputStream().write(("GET /profile $version\r\n" + headers.joinToString("") { "$it\r\n" } + "Connection: close\r\n\r\n").toByteArray())
            socket.getInputStream().bufferedReader().readLine().split(" ")[1].toInt()
        }

    @Test
    fun `answers a request that carries the token and none without it`() {
        assertEquals(200, send("GET", "/profile").statusCode())
        assertEquals(401, send("GET", "/profile", token = null).statusCode())
        assertEquals(401, send("GET", "/profile", token = "x".repeat(40)).statusCode())
        // A prefix of the token, or the token with more behind it, is no token.
        assertEquals(401, send("GET", "/profile", token = token.dropLast(1)).statusCode())
        assertEquals(401, send("GET", "/profile", token = "${token}t").statusCode())
        assertEquals(401, send("POST", "/profile/recording", token = "wrong").statusCode())
        // Nothing was started by the requests it refused.
        assertEquals(null, profiler.recordingState())
        val status = String(send("GET", "/profile").body())
        assertTrue(status.startsWith("{\"recording\":null,\"sampler\":null,\"bundles\":{\"game\":\"abc12345\"},\"cpuClockResolutionNanos\":"), status)
    }

    @Test
    fun `answers a request addressed to its own address only, and none from a web page`() {
        val ok = "Authorization: Bearer $token"
        assertEquals(200, raw(listOf("Host: 127.0.0.1:${control.port}", ok)))
        assertEquals(200, raw(listOf("Host: localhost:${control.port}", ok)))
        // A page whose own name resolves to 127.0.0.1 (DNS rebinding) sends its name.
        assertEquals(421, raw(listOf("Host: evil.example:${control.port}", ok)))
        assertEquals(421, raw(listOf("Host: 127.0.0.1", ok)))
        assertEquals(421, raw(listOf("Host: 127.0.0.1:1", ok)))
        // HTTP/1.1 has no request without a host. Whether the JDK's server refuses it (400) before the endpoint sees it
        // depends on its version (25.0.5 does, 25.0.2 passes it on); the endpoint refuses it (421) all the same.
        assertTrue(raw(emptyList()) in listOf(400, 421))
        assertTrue(raw(listOf(ok)) in listOf(400, 421))
        // HTTP/1.0 may come without a host, in every version of the server: the endpoint's own refusal, token or not.
        assertEquals(421, raw(emptyList(), "HTTP/1.0"))
        assertEquals(421, raw(listOf(ok), "HTTP/1.0"))
        // A browser always sends its page's origin.
        assertEquals(403, raw(listOf("Host: 127.0.0.1:${control.port}", "Origin: https://evil.example", ok)))
    }

    @Test
    fun `listens on the loopback address and no other`() {
        assertEquals(InetAddress.getByAddress(byteArrayOf(127, 0, 0, 1)), control.address.address)
        val others = NetworkInterface.networkInterfaces().toList().filter { it.isUp }.flatMap { it.inetAddresses.toList() }
            .filter { it is Inet4Address && !it.isLoopbackAddress }
        for (other in others) {
            val refused = try {
                Socket().use { it.connect(InetSocketAddress(other, control.port), 1000) }
                false
            } catch (_: java.io.IOException) {
                true
            }
            assertTrue(refused, "$other reaches the endpoint")
        }
    }

    @Test
    fun `starts and ends the recording and the sampler, and says why it cannot`() {
        assertEquals(404, send("GET", "/nothing").statusCode())
        assertEquals(409, send("POST", "/profile/recording/snapshot").statusCode())
        assertEquals(400, send("POST", "/profile/recording?settings=nope").statusCode())
        assertEquals(400, send("POST", "/profile/sampler?period=0").statusCode())
        assertEquals(400, send("POST", "/profile/sampler?period=many").statusCode())

        assertEquals(200, send("POST", "/profile/recording?maxAge=60").statusCode())
        assertEquals(409, send("POST", "/profile/recording").statusCode())
        assertTrue(String(send("GET", "/profile").body()).contains("\"maxAgeSeconds\":60,\"maxSize\":67108864,\"boot\":false"))
        val snapshot = send("POST", "/profile/recording/snapshot")
        assertEquals(200, snapshot.statusCode())
        // A JFR file starts with FLR.
        assertEquals("FLR", String(snapshot.body().copyOf(3)))
        val stopped = send("DELETE", "/profile/recording")
        assertEquals("FLR", String(stopped.body().copyOf(3)))
        assertEquals(null, profiler.recordingState())

        assertEquals(200, send("POST", "/profile/sampler?period=5").statusCode())
        assertTrue(String(send("GET", "/profile").body()).contains("\"periodMillis\":5"))
        assertEquals(200, send("POST", "/profile/sampler/snapshot").statusCode())
        val profile = send("DELETE", "/profile/sampler")
        assertTrue(String(profile.body()).startsWith("{\"nodes\":[{\"id\":1,"), String(profile.body()))
        assertEquals(409, send("DELETE", "/profile/sampler").statusCode())
        assertFalse(String(send("GET", "/profile").body()).contains("periodMillis"))
    }
}
