package com.minekube.games.runtime

import com.minekube.runtime.Bundles
import com.minekube.runtime.Platform
import net.kyori.adventure.text.Component
import net.kyori.adventure.text.format.NamedTextColor
import org.bukkit.plugin.java.JavaPlugin

/**
 * Hosts game bundles. Each `games/<id>.js` file is one installed game with its own JS context.
 * Changing the file swaps the game in place; deleting it uninstalls the game. No restart.
 *
 * With a `connector.json` in the plugin folder, the server is also reachable through Minekube's relays
 * (the connector, `PaperConnector`), once it listens.
 */
class MinekubeGames : JavaPlugin(), Platform<GameHost> {
    private lateinit var bundles: Bundles<GameHost>
    private var connector: AutoCloseable? = null

    override val bundleClassLoader: ClassLoader get() = javaClass.classLoader

    override fun onEnable() {
        bundles = Bundles(this, dataFolder.toPath().resolve("games"))
        server.scheduler.runTaskTimer(this, Runnable(bundles::sync), 0L, 5L)
        logger.info("Watching ${bundles.directory} for game bundles (JS engine: ${bundles.engine.implementationName})")
        // The first tick: the server listens by then, and the connector takes its channel initializer.
        server.scheduler.runTask(this, Runnable(::startConnector))
    }

    private fun startConnector() {
        val config = dataFolder.toPath().resolve("connector.json")
        if (!config.toFile().exists()) return
        if (Runtime.version().feature() < 22) {
            logger.warning("The connector needs Java 22 or newer; this server runs Java ${Runtime.version().feature()}.")
            return
        }
        connector = try {
            Class.forName("com.minekube.games.runtime.connector.PaperConnector", true, javaClass.classLoader)
                .getConstructor(org.bukkit.plugin.Plugin::class.java, java.nio.file.Path::class.java)
                .newInstance(this, config) as AutoCloseable
        } catch (failure: Exception) {
            logger.severe("The connector did not start: ${(failure as? java.lang.reflect.InvocationTargetException)?.targetException ?: failure}")
            null
        }
    }

    override fun onDisable() {
        connector?.close()
        bundles.close()
    }

    override fun host(id: String) = GameHost(this, id)

    override fun isBundleThread(): Boolean = server.isPrimaryThread

    override fun runOnBundleThread(task: () -> Unit) {
        if (isEnabled) server.scheduler.runTask(this, Runnable(task))
    }

    override fun notify(message: String, failure: Boolean) {
        logger.info(message)
        val text = Component.text("[games] ", NamedTextColor.DARK_AQUA)
            .append(Component.text(message, if (failure) NamedTextColor.RED else NamedTextColor.GREEN))
        server.onlinePlayers.filter { it.hasPermission("minekube.games.dev") }.forEach { it.sendMessage(text) }
    }
}
