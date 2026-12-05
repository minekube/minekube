package com.minekube.network.runtime

import com.minekube.runtime.Bundles
import com.minekube.runtime.Platform
import com.velocitypowered.api.permission.Tristate
import com.velocitypowered.api.proxy.ProxyServer
import net.kyori.adventure.text.Component
import net.kyori.adventure.text.format.NamedTextColor
import java.nio.file.Path
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.logging.Logger

/**
 * Hosts network bundles on Velocity. Each `bundles/<id>.js` in the plugin's data directory is one bundle
 * with its own JS context, swapped on change and removed on delete, like games on Paper.
 *
 * Velocity has no main thread: events, commands and futures arrive on its network and event threads.
 * Bundles run on one thread of their own, the runtime's, which is their main thread: everything that
 * calls into JS is handed to it, by the host and by the runtime core's `Callbacks`.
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

    override fun isBundleThread(): Boolean = ::thread.isInitialized && Thread.currentThread() === thread

    override fun runOnBundleThread(task: () -> Unit) {
        try {
            executor.execute(task)
        } catch (_: RejectedExecutionException) {
            // Shut down: the bundles are gone.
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
