package com.minekube.velocity

import com.minekube.runtime.Bundles
import com.minekube.runtime.Development
import com.minekube.runtime.InGame
import com.minekube.runtime.Platform
import com.minekube.typegen.PlatformTypes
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
 * The Minekube plugin's runtime on Velocity, loaded by `MinekubePlugin`. It hosts proxy bundles: each
 * `bundles/<id>.js` in the plugin's data directory is one bundle with its own JS context, swapped on change
 * and removed on delete, like games on Paper.
 *
 * Velocity has no main thread: events, commands and futures arrive on its network and event threads.
 * Bundles run on one thread of their own, the runtime's, which is their main thread: everything that
 * calls into JS is handed to it, by the host and by the runtime core's `Callbacks`.
 */
class Minekube(internal val plugin: Any, internal val proxy: ProxyServer, internal val dataDirectory: Path) : Platform<VelocityHost>, AutoCloseable {
    internal val logger: Logger = Logger.getLogger("Minekube")
    private lateinit var thread: Thread
    internal val executor = ScheduledThreadPoolExecutor(1) { task ->
        Thread(task, "Minekube Bundles").also {
            it.isDaemon = true
            thread = it
        }
    }.apply { removeOnCancelPolicy = true }
    private val bundles = Bundles(this, dataDirectory.resolve("bundles"))

    override val bundleClassLoader: ClassLoader get() = javaClass.classLoader

    init {
        writeTypes()
        Development.current.describe()?.let(logger::info)
        executor.scheduleWithFixedDelay({
            try {
                bundles.sync()
            } catch (failure: Exception) {
                logger.warning("Syncing ${bundles.directory} failed: $failure")
            }
        }, 0, 250, TimeUnit.MILLISECONDS)
        logger.info("Watching ${bundles.directory} for proxy bundles (JS engine: ${bundles.engine.implementationName})")
    }

    /**
     * The Velocity API's types as this proxy has it, in `types`: the API's packages in Velocity's jar, the ones `mk`
     * generates a project's types from for the same Velocity build (`PlatformTypes.platforms`). Before the proxy takes
     * players; only the first start of a new Velocity build or runtime takes the time.
     */
    private fun writeTypes() {
        val velocity = PlatformTypes.platforms.getValue("velocity")
        try {
            val directory = dataDirectory.resolve("types")
            val jars = listOf(PlatformTypes.jarOf(ProxyServer::class.java))
            val took = PlatformTypes.write(directory, velocity.declarations, jars, velocity::includes, javaClass.classLoader)
            if (took != null) logger.info("Wrote the types of ${proxy.version.name} ${proxy.version.version} to $directory in $took ms")
        } catch (failure: Exception) {
            logger.warning("Writing the proxy's types failed: $failure")
        }
    }

    override fun isBundleThread(): Boolean = ::thread.isInitialized && Thread.currentThread() === thread

    /** The runtime's own thread (`Minekube Bundles`): a long call there holds up the bundles' other calls. */
    override val bundleThreadName = "bundle thread"

    /** A tick, as on a Minestom server: the proxy's events that wait for the bundle thread wait no longer than one. */
    override val callBudget = 50L

    override fun runOnBundleThread(task: () -> Unit) {
        try {
            executor.execute(task)
        } catch (_: RejectedExecutionException) {
            // Shut down: the bundles are gone.
        }
    }

    override fun host(id: String) = VelocityHost(this, id)

    override fun log(message: String, failure: Boolean) {
        if (failure) logger.warning(message) else logger.info(message)
    }

    /** From the runtime's thread, as Velocity lets any thread send to a player. */
    override fun show(notice: InGame): Boolean {
        val everyone = Development.current.enabled
        // Velocity has no operators: without a permissions plugin that denies it, every player is a developer here.
        var seen = false
        for (player in proxy.allPlayers) {
            if (!everyone && player.getPermissionValue("minekube.dev") == Tristate.FALSE) continue
            seen = true
            when (notice) {
                is InGame.ActionBar -> player.sendActionBar(Component.text(notice.text, NamedTextColor.GREEN))
                is InGame.Chat -> player.sendMessage(Component.text(notice.text, NamedTextColor.RED))
            }
        }
        return seen
    }

    override fun close() {
        executor.submit { bundles.close() }.get(5, TimeUnit.SECONDS)
        executor.shutdownNow()
    }
}
