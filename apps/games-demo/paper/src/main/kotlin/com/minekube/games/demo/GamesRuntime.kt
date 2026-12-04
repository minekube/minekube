package com.minekube.games.demo

import com.google.gson.Gson
import com.google.gson.JsonObject
import com.google.gson.JsonParseException
import com.google.gson.JsonParser
import com.sun.net.httpserver.HttpExchange
import com.sun.net.httpserver.HttpServer
import io.papermc.paper.plugin.lifecycle.event.types.LifecycleEvents
import org.bukkit.entity.Player
import org.bukkit.event.HandlerList
import org.bukkit.plugin.java.JavaPlugin
import org.bukkit.scheduler.BukkitTask
import java.net.InetSocketAddress
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.security.MessageDigest
import java.time.Duration
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ExecutionException
import java.util.concurrent.Semaphore
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.nio.file.Path

/** Owns Games resources while the host plugin owns Paper's lifecycle. */
class GamesRuntime(private val plugin: JavaPlugin) : AutoCloseable {
    private val server = plugin.server
    private val logger = plugin.logger
    private val native = NativeActions.Context(server, ManagedWorldStorage(server, logger))
    private val json = Gson()
    private val eventSlots = Semaphore(16)
    private var local: LocalBundle? = null
    private var delivery: CompletableFuture<Void?> = CompletableFuture.completedFuture(null)
    private lateinit var gameplay: LegacyDemoBindings
    private lateinit var http: HttpServer
    private lateinit var client: HttpClient
    private lateinit var events: URI
    private lateinit var authorization: String
    private var refresh: BukkitTask? = null
    @Volatile private var running = false
    private var closed = false

    /** Called on the server thread from the host plugin's onEnable. */
    fun start() {
        check(!running && !closed) { "Games runtime has already started or closed" }
        val token = System.getenv("MINEKUBE_GAMES_TOKEN").takeUnless { it.isNullOrBlank() }
            ?: error("Set MINEKUBE_GAMES_TOKEN to enable the Games adapter.")
        authorization = "Bearer $token"
        events = URI.create(System.getenv("MINEKUBE_GAMES_EVENTS_URL") ?: "http://127.0.0.1:8787/api/events")
        val port = (System.getenv("MINEKUBE_GAMES_ADAPTER_PORT") ?: "8788").toInt()
        val contract = GameContract.openApi
        try {
            local = System.getenv("MINEKUBE_GAMES_LOCAL_BUNDLE")?.let { LocalBundle(Path.of(it), logger) }
            val bundle = local
            gameplay = LegacyDemoBindings(plugin, { tag, facts -> bundle?.handle(tag, facts) ?: LocalDecision() }) {
                emit(GameContract.encodeEvent(it))
            }
            client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(2)).build()
            http = HttpServer.create(InetSocketAddress("127.0.0.1", port), 16)
            http.createContext("/") { exchange -> handle(exchange, contract) }
            server.pluginManager.registerEvents(gameplay, plugin)
            GameContract.nativeEvents.forEach { event -> event.register(plugin, gameplay) { emit(it) } }
            if (bundle != null) {
                refresh = server.scheduler.runTaskTimerAsynchronously(plugin, Runnable(bundle::refresh), 0L, 20L)
            }
            running = true
            plugin.lifecycleManager.registerEventHandler(LifecycleEvents.COMMANDS) { event ->
                if (running) event.registrar().register(
                    "game", "Game commands", PaperGameCommand({ running }, ::emitCommand, listOf(listOf("survival", "settings"))),
                )
            }
            http.start()
            logger.info("Games HTTP adapter listening on ${http.address}")
        } catch (failure: Throwable) {
            runCatching(::close).exceptionOrNull()?.let(failure::addSuppressed)
            throw failure
        }
    }

    /** Called on the server thread from the host plugin's onDisable. */
    override fun close() {
        if (closed) return
        closed = true
        running = false
        refresh?.cancel()
        if (::http.isInitialized) http.stop(0)
        if (::client.isInitialized) client.shutdownNow()
        if (::gameplay.isInitialized) {
            HandlerList.unregisterAll(gameplay)
            gameplay.stop()
        }
        local?.close()
    }

    private fun emit(event: JsonObject): Boolean =
        enqueue(event.get("_tag").asString) { CompletableFuture.completedFuture(event) }

    private fun emitCommand(player: Player, args: List<String>): Boolean = enqueue("command.invoked") {
        // Earlier selections may still be updating the bound items. Read them on tick after delivery.
        CompletableFuture.supplyAsync(
            { if (player.isConnected) GameContract.encodeEvent(gameplay.commandInvoked(player, args)) else null },
            { task -> server.scheduler.runTask(plugin, task) },
        )
    }

    private fun enqueue(tag: String, snapshot: () -> CompletableFuture<JsonObject?>): Boolean {
        if (!running || !eventSlots.tryAcquire()) return false
        // Called on the server thread. Requests run off-thread in emission order.
        delivery = delivery.thenCompose {
            if (running) snapshot() else CompletableFuture.completedFuture(null)
        }
            .thenCompose { event ->
                if (!running || event == null) return@thenCompose CompletableFuture.completedFuture(null)
                val request = HttpRequest.newBuilder(events)
                    .header("Authorization", authorization)
                    .header("Content-Type", "application/json")
                    .timeout(Duration.ofSeconds(if (tag == "command.invoked") 100 else 8))
                    .POST(HttpRequest.BodyPublishers.ofString(json.toJson(event)))
                    .build()
                client.sendAsync(request, HttpResponse.BodyHandlers.discarding())
            }
            .handle { response, failure ->
                eventSlots.release()
                if (failure != null || response != null && response.statusCode() != 200) {
                    val detail = failure?.message ?: response?.let { "HTTP ${it.statusCode()}" }
                    logger.warning("Worker did not handle $tag: $detail")
                }
                null
            }
        return true
    }

    private fun handle(exchange: HttpExchange, contract: String) = exchange.use {
        val header = exchange.requestHeaders.getFirst("Authorization")
        if (header == null || !MessageDigest.isEqual(authorization.toByteArray(), header.toByteArray())) {
            exchange.replyError(401, "Unauthorized")
            return@use
        }
        when ("${exchange.requestMethod} ${exchange.requestURI.path}") {
            "GET /openapi.json" -> exchange.replyJson(200, contract)
            "GET /status" -> exchange.onTick(operation = { gameplay.status() })
            "POST /actions" -> exchange.handleAction()
            else -> exchange.replyError(404, "Unknown route")
        }
    }

    private fun HttpExchange.handleAction() {
        val body = requestBody.readNBytes(8193)
        if (body.size > 8192) {
            replyError(413, "Action too large")
            return
        }
        val action = try {
            val payload = JsonParser.parseString(body.toString(Charsets.UTF_8))
            require(payload.isJsonObject) { "Expected an action object" }
            GameContract.prepareAction(payload.asJsonObject, native, gameplay)
        } catch (_: JsonParseException) {
            replyError(422, "Expected an action object")
            return
        } catch (rejected: IllegalArgumentException) {
            replyError(422, rejected.message ?: "Invalid action")
            return
        }
        val timeout = if (action.slow) 45L else 3L
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(timeout)
        onTick(timeout, action.onTick) { result ->
            result.get(deadline - System.nanoTime(), TimeUnit.NANOSECONDS)
        }
    }

    private fun <T> HttpExchange.onTick(timeout: Long = 3, operation: () -> T, complete: (T) -> Any = { it as Any }) {
        val result = server.scheduler.callSyncMethod(plugin, operation)
        try {
            replyJson(200, json.toJson(complete(result.get(timeout, TimeUnit.SECONDS))))
        } catch (failed: ExecutionException) {
            val cause = failed.cause
            if (cause is IllegalArgumentException) {
                replyError(422, cause.message ?: "Invalid action")
            } else {
                logger.warning("Game action failed: $cause")
                replyError(500, "Game action failed")
            }
        } catch (_: TimeoutException) {
            result.cancel(false)
            replyError(503, "Minecraft tick did not answer in time")
        } catch (_: InterruptedException) {
            result.cancel(false)
            Thread.currentThread().interrupt()
        }
    }

    private fun HttpExchange.replyError(status: Int, message: String) = replyJson(status, json.toJson(mapOf("error" to message)))

    private fun HttpExchange.replyJson(status: Int, value: String) {
        val body = value.toByteArray()
        responseHeaders.set("Content-Type", "application/json")
        sendResponseHeaders(status, body.size.toLong())
        responseBody.write(body)
    }
}
