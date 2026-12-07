package com.minekube.paper

import com.minekube.runtime.Bundles
import com.minekube.runtime.Platform
import com.minekube.typegen.PlatformTypes
import net.kyori.adventure.text.Component
import net.kyori.adventure.text.format.NamedTextColor
import org.bukkit.plugin.java.JavaPlugin

/**
 * The Minekube plugin on Paper. It hosts game bundles: each `games/<id>.js` file is one installed game with
 * its own JS context. Changing the file swaps the game in place; deleting it uninstalls the game. No restart.
 *
 * With a `connector.json` in the plugin folder, the server is also reachable through Minekube's relays
 * (the connector, `PaperConnector`), once it listens.
 */
class Minekube : JavaPlugin(), Platform<PaperHost> {
    private lateinit var bundles: Bundles<PaperHost>
    private var connector: AutoCloseable? = null

    override val bundleClassLoader: ClassLoader get() = javaClass.classLoader

    override fun onEnable() {
        writeTypes()
        bundles = Bundles(this, dataFolder.toPath().resolve("games"))
        server.scheduler.runTaskTimer(this, Runnable(bundles::sync), 0L, 5L)
        logger.info("Watching ${bundles.directory} for game bundles (JS engine: ${bundles.engine.implementationName})")
        // The first tick: the server listens by then, and the connector takes its channel initializer.
        server.scheduler.runTask(this, Runnable(::startConnector))
    }

    /**
     * The Paper API's types as this server has it, in `types`: from the API jars on the server's class path, the
     * ones `mk` generates a project's types from for the same Paper build (`PlatformTypes.platforms`). Before the
     * server starts, so they are there once it is; only the first start of a new Paper build or runtime takes the time.
     * Not with `MINEKUBE_TYPES=0`, as in the runtime's image: nobody reads a hosted server's types, and on a fresh
     * `/data` every start would take that time, seconds on a server limited to a few cores.
     */
    private fun writeTypes() {
        if (System.getenv("MINEKUBE_TYPES") == "0") return
        val paper = PlatformTypes.platforms.getValue("paper")
        val jars = PlatformTypes.classPath(org.bukkit.Bukkit::class.java.classLoader).filter(paper::scans)
        if (jars.isEmpty()) return logger.warning("Found no Paper API jars on the server's class path; no types for this server.")
        try {
            val took = PlatformTypes.write(dataFolder.toPath().resolve("types"), paper.declarations, jars, paper::includes, javaClass.classLoader)
            if (took != null) logger.info("Wrote the types of ${server.version} to ${dataFolder.toPath().resolve("types")} in $took ms")
        } catch (failure: Exception) {
            logger.warning("Writing the server's types failed: $failure")
        }
    }

    private fun startConnector() {
        val config = dataFolder.toPath().resolve("connector.json")
        if (!config.toFile().exists()) return
        if (Runtime.version().feature() < 22) {
            logger.warning("The connector needs Java 22 or newer; this server runs Java ${Runtime.version().feature()}.")
            return
        }
        connector = try {
            Class.forName("com.minekube.paper.connector.PaperConnector", true, javaClass.classLoader)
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

    override fun host(id: String) = PaperHost(this, id)

    override fun isBundleThread(): Boolean = server.isPrimaryThread

    override fun runOnBundleThread(task: () -> Unit) {
        if (isEnabled) server.scheduler.runTask(this, Runnable(task))
    }

    override fun notify(message: String, failure: Boolean) {
        logger.info(message)
        val text = Component.text("[games] ", NamedTextColor.DARK_AQUA)
            .append(Component.text(message, if (failure) NamedTextColor.RED else NamedTextColor.GREEN))
        server.onlinePlayers.filter { it.hasPermission("minekube.dev") }.forEach { it.sendMessage(text) }
    }
}
