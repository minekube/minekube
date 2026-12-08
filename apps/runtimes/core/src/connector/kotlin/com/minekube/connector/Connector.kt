package com.minekube.connector

import io.netty.bootstrap.Bootstrap
import io.netty.buffer.ByteBuf
import io.netty.buffer.ByteBufAllocator
import io.netty.channel.Channel
import io.netty.channel.ChannelFuture
import io.netty.channel.ChannelHandlerContext
import io.netty.channel.ChannelInboundHandlerAdapter
import io.netty.channel.EventLoopGroup
import com.minekube.runtime.ApiAnswer
import com.minekube.runtime.Instance
import java.lang.foreign.MemorySegment
import java.lang.foreign.ValueLayout.JAVA_BYTE
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.SocketAddress
import java.nio.file.Path
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.locks.StampedLock
import java.util.logging.Level
import java.util.logging.Logger

/**
 * The connector in this process: the Rust library from `packages/connect/connector`, started from the plugin's
 * `connector.json`. Each player stream it takes becomes a Netty connection to the platform made by `dial`:
 * a local channel to the platform's [PlayerServerChannel] on Paper and Velocity ([Dial.local]), so the
 * platform sees an ordinary connection with the player's address. Mechanism only: what the connector does
 * is in its config.
 */
class Connector private constructor(
    private val lib: Native,
    private val dial: Dial,
    private val group: EventLoopGroup,
) : AutoCloseable {
    // The native connector; NULL once stopped. Every native call holds the read lock and checks it, and
    // close() takes it away under the write lock before freeing it, so no call ever uses a freed handle.
    private var handle: MemorySegment = MemorySegment.NULL
    private val calls = StampedLock()
    private val sessions = ConcurrentHashMap<Long, Session>()

    /** The instance id, the connector's public key. */
    val id: String get() = running(lib::id)

    /** The loopback port of each server name the config gives a selector. */
    val servers: Map<String, Int>
        get() = running(lib::servers).lines().filter { it.isNotBlank() }.associate { line ->
            line.substringBeforeLast(' ') to line.substringAfterLast(' ').toInt()
        }

    val sessionCount: Int get() = sessions.size

    /** A short-lived token for `audience`, signed with the instance's key; null while it belongs to no network or the connector stopped. */
    fun token(audience: String): String? = native(null) { lib.token(it, audience) }

    /** Whether this is a managed instance and which, as JSON tagged by `_tag`; null once stopped. */
    fun self(): String? = native(null) { lib.self(it) }

    /** The network the instance is in now; null while it is in none, without an API, or once stopped. */
    fun network(): String? = native(null) { lib.network(it) }

    /** Tells the connector the digests of the bundles that run; it reports them to the API when they changed. */
    fun running(digests: List<String>) {
        try {
            native(Unit) { lib.running(it, digests) }
        } catch (failure: IllegalStateException) {
            logger.log(Level.WARNING, "Reporting the running bundles failed", failure)
        }
    }

    // Bundles' requests to the API, by the number the connector answers them with (`requests`, one per process).
    private val answers = ConcurrentHashMap<Long, CompletableFuture<ApiAnswer>>()

    /**
     * A bundle's request to the API, signed by the connector; null while the instance belongs to no network or the
     * connector stopped. Throws with the connector's reason for a request a bundle may not make. Cancelling the future
     * (a bundle that no longer waits, its fiber interrupted) ends the request in the connector and frees its place.
     */
    fun api(method: String, path: String, body: String?): CompletableFuture<ApiAnswer>? {
        val request = requests.incrementAndGet()
        val answer = CompletableFuture<ApiAnswer>()
        answers[request] = answer
        answer.whenComplete { _, _ ->
            if (answer.isCancelled && answers.remove(request) != null) native(Unit) { lib.cancel(it, request) }
        }
        val sent = try {
            native(false) { lib.api(it, request, method, path, body) }
        } catch (failure: RuntimeException) {
            answers.remove(request)
            throw failure
        }
        if (!sent) answers.remove(request)
        return if (sent) answer else null
    }

    // Reports the platform's players to the connector, which tells the registry.
    private val reports = Executors.newSingleThreadScheduledExecutor { task -> Thread(task, "Minekube Connector Report").apply { isDaemon = true } }

    // What the platform says of itself, read for each report; set once the connector started.
    @Volatile private var platform: Platform? = null

    /**
     * Reports the platform's load now, instead of with the next report every 5 s: a platform that starts taking players
     * says so, and the connector tells the API at once. On the reports' thread, as every report, so an older reading
     * never overwrites a newer one.
     */
    fun report() {
        try {
            reports.execute(::reportNow)
        } catch (_: RejectedExecutionException) {
            // Closed: nothing to report to.
        }
    }

    private fun reportNow() {
        val load = try {
            platform?.load?.invoke() ?: return
        } catch (failure: Exception) {
            logger.log(Level.FINE, "Reading the platform's players failed", failure)
            return
        }
        native(Unit) { lib.report(it, load.ready, load.players, load.maxPlayers) }
    }

    /** Calls into the connector with its handle, or answers `stopped` once it stopped. */
    private inline fun <T> native(stopped: T, call: (MemorySegment) -> T): T {
        val stamp = calls.readLock()
        try {
            val native = handle
            return if (native == MemorySegment.NULL) stopped else call(native)
        } finally {
            calls.unlockRead(stamp)
        }
    }

    private fun <T : Any> running(call: (MemorySegment) -> T): T = native(null, call) ?: throw IllegalStateException("The connector stopped")

    /**
     * Stops the connector. Players still connected lose their connection; their local channels close
     * once the native side is gone, and closing them calls nothing native.
     */
    override fun close(): Unit = synchronized(Companion) {
        if (current !== this) return
        Instance.disconnect()
        reports.shutdownNow()
        reports.awaitTermination(10, TimeUnit.SECONDS)
        val stamp = calls.writeLock()
        val stopping = handle
        handle = MemorySegment.NULL
        calls.unlockWrite(stamp)
        // No callback runs once this returns: the connector's runtime is shut down.
        lib.stop(stopping)
        current = null
        // Their answers never come now.
        val unanswered = answers.values.toList()
        answers.clear()
        unanswered.forEach { it.completeExceptionally(IllegalStateException("The connector stopped")) }
        val open = sessions.values.toList()
        sessions.clear()
        open.forEach(Session::close)
    }

    /** One player stream and the local channel it is bridged to. */
    private inner class Session(val id: Long) {
        private var channel: Channel? = null
        private var pending: MutableList<ByteBuf>? = mutableListOf()
        private var closed = false

        /** Bytes from the player; held until the local connection is up. */
        fun data(bytes: ByteBuf) {
            val open = synchronized(this) {
                when {
                    closed -> null.also { bytes.release() }
                    channel == null -> null.also { pending!!.add(bytes) }
                    else -> channel
                }
            } ?: return
            open.writeAndFlush(bytes, open.voidPromise())
        }

        /** On the channel's event loop, once connected: sends what arrived meanwhile. */
        fun connected(connected: Channel) {
            synchronized(this) {
                if (closed) {
                    connected.close()
                    return
                }
                pending!!.forEach { connected.write(it, connected.voidPromise()) }
                pending = null
                channel = connected
            }
            connected.flush()
        }

        /** The player side ended (or the connector stopped). */
        fun close() {
            val open = synchronized(this) {
                if (closed) return
                closed = true
                pending?.forEach(ByteBuf::release)
                pending = null
                channel
            }
            open?.close()
        }

        fun writable() {
            val open = synchronized(this) { channel } ?: return
            open.eventLoop().execute {
                open.config().isAutoRead = true
                open.read()
            }
        }
    }

    /** Bytes the platform sends go to the player; the platform closing ends the session. */
    private inner class Bridge(private val session: Session) : ChannelInboundHandlerAdapter() {
        override fun channelRead(ctx: ChannelHandlerContext, message: Any) {
            val bytes = message as ByteBuf
            try {
                val written = native(-1) { lib.write(it, session.id, MemorySegment.ofBuffer(bytes.nioBuffer()), bytes.readableBytes().toLong()) }
                if (written == 0) ctx.channel().config().isAutoRead = false
            } catch (failure: Throwable) {
                logger.log(Level.WARNING, "Passing bytes to the connector failed", failure)
                ctx.close()
            } finally {
                bytes.release()
            }
        }

        override fun channelWritabilityChanged(ctx: ChannelHandlerContext) {
            try {
                native(Unit) { lib.pause(it, session.id, !ctx.channel().isWritable) }
            } catch (failure: Throwable) {
                logger.log(Level.WARNING, "Backpressure toward the connector failed", failure)
            }
            super.channelWritabilityChanged(ctx)
        }

        override fun channelInactive(ctx: ChannelHandlerContext) {
            if (sessions.remove(session.id) != null) closeNative(session.id)
            super.channelInactive(ctx)
        }

        @Suppress("OVERRIDE_DEPRECATION")
        override fun exceptionCaught(ctx: ChannelHandlerContext, cause: Throwable) {
            logger.log(Level.FINE, "Connector session ${session.id} failed", cause)
            ctx.close()
        }
    }

    private fun closeNative(id: Long) {
        try {
            native(Unit) { lib.close(it, id) }
        } catch (failure: Throwable) {
            logger.log(Level.WARNING, "Closing a connector session failed", failure)
        }
    }

    private fun open(id: Long, client: InetSocketAddress) {
        val session = Session(id)
        sessions[id] = session
        dial.connect(Bootstrap().group(group).handler(Bridge(session)), client)
            .addListener { future ->
                if (future.isSuccess) {
                    session.connected((future as ChannelFuture).channel())
                } else {
                    logger.warning("Connecting a player to the server failed: ${future.cause()}")
                    session.close()
                    if (sessions.remove(id) != null) closeNative(id)
                }
            }
    }

    companion object {
        /** Numbers bundles' requests to the API: never the same twice in this process, whichever connector sends them. */
        private val requests = AtomicLong()

        /** Set while a connector runs; the native callbacks go here. One per process. */
        @Volatile
        private var current: Connector? = null

        @Volatile
        private var logger: Logger = Logger.getLogger("MinekubeConnector")

        /**
         * Starts the connector with `config` (the contents of `connector.json`), keeping its key and native
         * library in `directory`, and connecting every player stream to the platform with `dial`, on `group`,
         * which the caller owns.
         */
        @JvmStatic
        fun start(directory: Path, config: String, platform: Platform, dial: Dial, group: EventLoopGroup, log: Logger): Connector = synchronized(Companion) {
            // Under the same lock as close(), so a new connector starts only once the old one is gone.
            check(current == null) { "A connector already runs in this process" }
            logger = log
            val lib = Native.load(directory)
            val connector = Connector(lib, dial, group)
            current = connector
            try {
                connector.handle = lib.start(config, directory, platform.name, platform.version)
            } catch (failure: RuntimeException) {
                current = null
                throw failure
            }
            connector.platform = platform
            // At once: a platform that takes no players yet (a server loading its worlds) says so right away.
            connector.report()
            connector.reports.scheduleWithFixedDelay(connector::reportNow, 5, 5, TimeUnit.SECONDS)
            // From now on the runtime tells the connector each change of the bundles that run, the first right away.
            Instance.connect(object : Instance.Link {
                override fun token(audience: String) = connector.token(audience)
                override fun self() = connector.self()
                override fun network() = connector.network()
                override fun api(method: String, path: String, body: String?) = connector.api(method, path, body)
                override fun running(digests: List<String>) = connector.running(digests)
            })
            return connector
        }

        // Native callbacks, on the connector's threads. They must never throw: an exception here ends the JVM.

        @JvmStatic
        fun onSession(id: Long, ip: MemorySegment, ipLen: Long, port: Short, host: MemorySegment, hostLen: Long) {
            try {
                val connector = current ?: return
                val address = ip.reinterpret(ipLen).toArray(JAVA_BYTE)
                val inet = InetAddress.getByAddress(if (address.isEmpty()) ByteArray(4) else address)
                connector.open(id, InetSocketAddress(inet, port.toInt() and 0xffff))
            } catch (failure: Throwable) {
                logger.log(Level.WARNING, "Taking a connector session failed", failure)
            }
        }

        @JvmStatic
        fun onData(id: Long, bytes: MemorySegment, len: Long) {
            try {
                val session = current?.sessions?.get(id) ?: return
                val buffer = ByteBufAllocator.DEFAULT.buffer(len.toInt())
                buffer.writeBytes(bytes.reinterpret(len).asByteBuffer())
                session.data(buffer)
            } catch (failure: Throwable) {
                logger.log(Level.WARNING, "Passing player bytes failed", failure)
            }
        }

        @JvmStatic
        fun onWritable(id: Long) {
            try {
                current?.sessions?.get(id)?.writable()
            } catch (failure: Throwable) {
                logger.log(Level.WARNING, "Resuming a connector session failed", failure)
            }
        }

        @JvmStatic
        fun onClosed(id: Long, reason: MemorySegment, len: Long) {
            try {
                current?.sessions?.remove(id)?.close()
            } catch (failure: Throwable) {
                logger.log(Level.WARNING, "Closing a connector session failed", failure)
            }
        }

        /** The API's answer to a bundle's request, with its `Retry-After` or -1; status 0 when none came, the reason as the body. */
        @JvmStatic
        fun onAnswer(request: Long, status: Int, retryAfter: Int, body: MemorySegment, len: Long) {
            try {
                val answer = current?.answers?.remove(request) ?: return
                val text = String(body.reinterpret(len).toArray(JAVA_BYTE))
                if (status == 0) {
                    answer.completeExceptionally(IllegalStateException(text))
                } else {
                    answer.complete(ApiAnswer(status, retryAfter, text))
                }
            } catch (failure: Throwable) {
                logger.log(Level.WARNING, "Passing the API's answer failed", failure)
            }
        }

        @JvmStatic
        fun onLog(level: Int, message: MemorySegment, len: Long) {
            try {
                val text = String(message.reinterpret(len).toArray(JAVA_BYTE))
                val severity = when (level) {
                    1 -> Level.SEVERE
                    2 -> Level.WARNING
                    3 -> Level.INFO
                    else -> Level.FINE
                }
                logger.log(severity, "[connector] $text")
            } catch (_: Throwable) {
                // Nothing to report it to.
            }
        }
    }
}

/**
 * How a player stream reaches the platform: [connect] opens the channel the stream is bridged to, on the
 * bootstrap's group with its handler, for a player at `client`.
 */
fun interface Dial {
    fun connect(bootstrap: Bootstrap, client: InetSocketAddress): ChannelFuture

    companion object {
        /**
         * A local channel to `address`, the platform's [PlayerServerChannel], whose handlers see the player's
         * address as the channel's: for platforms on Netty, which run their own initializer on it.
         */
        @JvmStatic
        fun local(address: SocketAddress) = Dial { bootstrap, client -> bootstrap.channelFactory { SessionChannel(client) }.connect(address) }
    }
}

/** The platform the connector runs in: its name (`paper`, `velocity`, `minestom`), version, and current load. */
class Platform(val name: String, val version: String, val load: () -> Load)

/** Players now, the most it takes (0 for no limit), and whether it takes players at all. */
data class Load(val ready: Boolean, val players: Int, val maxPlayers: Int)
