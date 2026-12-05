package com.minekube.network.runtime

import com.minekube.runtime.Bundles
import com.minekube.runtime.Platform
import com.velocitypowered.api.permission.Tristate
import com.velocitypowered.api.proxy.ProxyServer
import net.kyori.adventure.text.Component
import net.kyori.adventure.text.format.NamedTextColor
import java.nio.file.Path
import java.util.concurrent.Callable
import java.util.concurrent.ExecutionException
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.logging.Logger

/**
 * Hosts network bundles on Velocity. Each `bundles/<id>.js` in the plugin's data directory is one bundle
 * with its own JS context, swapped on change and removed on delete, like games on Paper.
 *
 * Velocity has no main thread: events, commands and futures arrive on its network and event threads.
 * Bundles run on one thread of their own, the runtime's, which is their main thread: everything that
 * calls into JS is handed to it ([execute] without waiting, [call] waiting for a result).
 */
class MinekubeNetwork(internal val plugin: Any, internal val proxy: ProxyServer, internal val dataDirectory: Path) : Platform<NetworkHost>, AutoCloseable {
    internal val logger: Logger = Logger.getLogger("MinekubeNetwork")
    private lateinit var thread: Thread
    internal val executor = ScheduledThreadPoolExecutor(1) { task ->
        Thread(task, "Minekube Network").also {
            it.isDaemon = true
            thread = it
        }
    }.apply { removeOnCancelPolicy = true }
    private val bundles = Bundles(this, dataDirectory.resolve("bundles"))

    override val bundleClassLoader: ClassLoader get() = javaClass.classLoader

    init {
        executor.scheduleWithFixedDelay({
            try {
                bundles.sync()
            } catch (failure: Exception) {
                logger.warning("Syncing ${bundles.directory} failed: $failure")
            }
        }, 0, 250, TimeUnit.MILLISECONDS)
        logger.info("Watching ${bundles.directory} for network bundles (JS engine: ${bundles.engine.implementationName})")
    }

    internal val onThread: Boolean get() = ::thread.isInitialized && Thread.currentThread() === thread

    /** Runs [task] on the runtime's thread: right away when already there, else next in line. */
    internal fun execute(task: () -> Unit) = if (onThread) task() else executor.execute(task)

    /**
     * Runs [task] on the runtime's thread and returns its result, waiting up to a second when called from
     * another thread, as Paper's runtime waits for the server thread. [fallback] stands in after that.
     */
    internal fun <T> call(label: String, fallback: T, task: () -> T): T {
        if (onThread) return task()
        return try {
            executor.submit(Callable(task)).get(1, TimeUnit.SECONDS)
        } catch (_: TimeoutException) {
            logger.warning("$label skipped: the runtime thread did not answer within a second")
            fallback
        } catch (failure: ExecutionException) {
            throw failure.cause ?: failure
        }
    }

    override fun host(id: String) = NetworkHost(this, id)

    override fun notify(message: String, failure: Boolean) {
        if (failure) logger.warning(message) else logger.info(message)
        val text = Component.text("[network] ", NamedTextColor.DARK_AQUA)
            .append(Component.text(message, if (failure) NamedTextColor.RED else NamedTextColor.GREEN))
        // Velocity has no operators: without a permissions plugin that denies it, every player is a developer here.
        proxy.allPlayers.filter { it.getPermissionValue("minekube.network.dev") != Tristate.FALSE }.forEach { it.sendMessage(text) }
    }

    override fun close() {
        executor.submit { bundles.close() }.get(5, TimeUnit.SECONDS)
        executor.shutdownNow()
    }
}
