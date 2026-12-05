package com.minekube.games.runtime

import com.minekube.runtime.Bundles
import com.minekube.runtime.Platform
import net.kyori.adventure.text.Component
import net.kyori.adventure.text.format.NamedTextColor
import org.bukkit.plugin.java.JavaPlugin

/**
 * Hosts game bundles. Each `games/<id>.js` file is one installed game with its own JS context.
 * Changing the file swaps the game in place; deleting it uninstalls the game. No restart.
 */
class MinekubeGames : JavaPlugin(), Platform<GameHost> {
    private lateinit var bundles: Bundles<GameHost>

    override val bundleClassLoader: ClassLoader get() = javaClass.classLoader

    override fun onEnable() {
        bundles = Bundles(this, dataFolder.toPath().resolve("games"))
        server.scheduler.runTaskTimer(this, Runnable(bundles::sync), 0L, 5L)
        logger.info("Watching ${bundles.directory} for game bundles (JS engine: ${bundles.engine.implementationName})")
    }

    override fun onDisable() = bundles.close()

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
