package com.minekube.runtime

import com.sun.net.httpserver.HttpExchange
import com.sun.net.httpserver.HttpServer
import java.net.InetAddress
import java.net.InetSocketAddress
import java.nio.file.Files
import java.security.MessageDigest
import java.util.concurrent.Executors

/**
 * The profiler's endpoint for the process that started this server, a development server: HTTP on 127.0.0.1, answering
 * only requests that carry [token]. The host (`mk server`) gives the port and the token in `MINEKUBE_CONTROL_PORT` and
 * `MINEKUBE_CONTROL_TOKEN`; without both there is no endpoint, which is every production instance. It is not the
 * connector's control channel, nothing forwards it, and a relay never reaches it.
 *
 * Four checks come before any route, each on its own:
 * - it listens on the loopback address only, so no other machine connects;
 * - a request has to name this endpoint as its host (`127.0.0.1:<port>` or `localhost:<port>`), so a web page whose own
 *   name resolves to 127.0.0.1 (DNS rebinding) gets nothing;
 * - a request with an `Origin` header comes from a web page, never from `mk`, and gets nothing;
 * - the token, as `Authorization: Bearer <token>`, compared in constant time.
 *
 * A bundle runs with the platform's whole API, so it can read the token from the environment as it can anything: this
 * is a development tool, and no production instance has one. One thread serves the requests, one at a time.
 */
internal class Control private constructor(private val profiler: Profiler, private val token: String, private val server: HttpServer) : AutoCloseable {
    val port: Int get() = server.address.port
    val address: InetSocketAddress get() = server.address

    init {
        server.createContext("/") { exchange ->
            try {
                answer(exchange)
            } catch (failure: Throwable) {
                // Whatever it was, the caller is told it failed, and the server goes on.
                reply(exchange, 500, "text/plain", "${failure.javaClass.simpleName}: ${failure.message}".toByteArray())
            } finally {
                exchange.close()
            }
        }
        server.executor = Executors.newSingleThreadExecutor { task -> Thread(task, "minekube-control").apply { isDaemon = true } }
        server.start()
    }

    private fun answer(exchange: HttpExchange) {
        val host = exchange.requestHeaders.getFirst("Host")?.substringBeforeLast(":", "")
        val hostPort = exchange.requestHeaders.getFirst("Host")?.substringAfterLast(":", "")
        if ((host != "127.0.0.1" && host != "localhost") || hostPort != port.toString()) {
            return reply(exchange, 421, "text/plain", "The endpoint answers requests addressed to 127.0.0.1 or localhost on its port only.".toByteArray())
        }
        if (!exchange.remoteAddress.address.isLoopbackAddress || exchange.requestHeaders.containsKey("Origin")) {
            return reply(exchange, 403, "text/plain", "Forbidden".toByteArray())
        }
        val given = exchange.requestHeaders.getFirst("Authorization")?.removePrefix("Bearer ") ?: ""
        if (!MessageDigest.isEqual(given.toByteArray(), token.toByteArray())) {
            return reply(exchange, 401, "text/plain", "The token is missing or wrong.".toByteArray())
        }
        val route = "${exchange.requestMethod} ${exchange.requestURI.path}"
        val query = (exchange.requestURI.query ?: "").split("&").filter { it.contains("=") }.associate { it.substringBefore("=") to it.substringAfter("=") }
        try {
            when (route) {
                "GET /profile" -> reply(exchange, 200, JSON, status().toByteArray())
                "POST /profile/recording" -> {
                    profiler.startRecording(
                        Profiler.Settings(
                            configuration = query["settings"] ?: "default",
                            maxAge = java.time.Duration.ofSeconds(query["maxAge"]?.toLong() ?: 600),
                            maxSize = query["maxSize"]?.toLong() ?: (64L * 1024 * 1024),
                        ),
                    )
                    reply(exchange, 200, JSON, status().toByteArray())
                }
                "POST /profile/recording/snapshot" -> file(exchange, profiler.snapshot())
                "DELETE /profile/recording" -> file(exchange, profiler.stopRecording())
                "POST /profile/sampler" -> {
                    profiler.startSampler(query["period"]?.toLong() ?: 10)
                    reply(exchange, 200, JSON, status().toByteArray())
                }
                "POST /profile/sampler/snapshot" -> reply(exchange, 200, JSON, profiler.samplerSnapshot().toByteArray())
                "DELETE /profile/sampler" -> reply(exchange, 200, JSON, profiler.stopSampler().toByteArray())
                else -> reply(exchange, 404, "text/plain", "No such route: $route".toByteArray())
            }
        } catch (failure: IllegalStateException) {
            reply(exchange, 409, "text/plain", (failure.message ?: "Not now").toByteArray())
        } catch (failure: IllegalArgumentException) {
            reply(exchange, 400, "text/plain", (failure.message ?: "Bad request").toByteArray())
        } catch (failure: NumberFormatException) {
            reply(exchange, 400, "text/plain", "A number is not one".toByteArray())
        }
    }

    /** What runs now: the recording, the sampler, the revision of each bundle and the thread CPU clock's resolution. */
    private fun status(): String {
        val recording = profiler.recordingState()?.let {
            "{\"configuration\":${quote(it.configuration)},\"since\":${quote(it.since.toString())},\"maxAgeSeconds\":${it.maxAge.seconds},\"maxSize\":${it.maxSize},\"boot\":${it.boot}}"
        } ?: "null"
        val sampler = profiler.samplerState()?.let { "{\"since\":${quote(it.since.toString())},\"periodMillis\":${it.periodMillis}}" } ?: "null"
        val bundles = profiler.bundles().entries.sortedBy { it.key }.joinToString(",") { "${quote(it.key)}:${quote(it.value)}" }
        val resolution = ThreadClock.resolution?.toString() ?: "null"
        return "{\"recording\":$recording,\"sampler\":$sampler,\"bundles\":{$bundles},\"cpuClockResolutionNanos\":$resolution}"
    }

    /** Sends the file, which is deleted. */
    private fun file(exchange: HttpExchange, path: java.nio.file.Path) {
        try {
            reply(exchange, 200, "application/octet-stream", Files.readAllBytes(path))
        } finally {
            Files.deleteIfExists(path)
        }
    }

    private fun reply(exchange: HttpExchange, status: Int, type: String, body: ByteArray) {
        exchange.responseHeaders.set("Content-Type", type)
        exchange.sendResponseHeaders(status, if (body.isEmpty()) -1 else body.size.toLong())
        if (body.isNotEmpty()) exchange.responseBody.use { it.write(body) }
    }

    override fun close() {
        server.stop(0)
        (server.executor as? java.util.concurrent.ExecutorService)?.shutdownNow()
    }

    companion object {
        private const val JSON = "application/json"

        /** The shortest token taken: 32 characters, which `mk server` makes of 32 random bytes. */
        const val MIN_TOKEN = 32

        /**
         * The endpoint the environment asks for, or null: the port in `MINEKUBE_CONTROL_PORT` (0 for any free one), the
         * token in `MINEKUBE_CONTROL_TOKEN`. Says why in [log] when it could not start; never fails the runtime.
         */
        internal fun fromEnvironment(profiler: Profiler, log: (String) -> Unit): Control? {
            val port = System.getenv("MINEKUBE_CONTROL_PORT") ?: return null
            val token = System.getenv("MINEKUBE_CONTROL_TOKEN") ?: ""
            if (token.length < MIN_TOKEN) {
                log("MINEKUBE_CONTROL_PORT is set without a MINEKUBE_CONTROL_TOKEN of at least $MIN_TOKEN characters: no profiler endpoint")
                return null
            }
            return try {
                open(profiler, port.toInt(), token).also { log("Profiler endpoint on 127.0.0.1:${it.port}") }
            } catch (failure: Exception) {
                log("The profiler endpoint did not start on 127.0.0.1:$port: ${failure.message}")
                null
            }
        }

        /** Opens the endpoint on [port] of the loopback address, 0 for a free one. */
        internal fun open(profiler: Profiler, port: Int, token: String): Control =
            Control(profiler, token, HttpServer.create(InetSocketAddress(InetAddress.getByAddress(byteArrayOf(127, 0, 0, 1)), port), 0))
    }
}
