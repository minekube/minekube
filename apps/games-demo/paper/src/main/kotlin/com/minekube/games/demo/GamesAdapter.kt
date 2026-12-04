package com.minekube.games.demo

import org.bukkit.plugin.java.JavaPlugin

class GamesAdapter : JavaPlugin() {
    private var runtime: GamesRuntime? = null

    override fun onEnable() {
        if (System.getenv("MINEKUBE_GAMES_TOKEN").isNullOrBlank()) {
            logger.warning("Set MINEKUBE_GAMES_TOKEN to enable the Games adapter.")
            server.pluginManager.disablePlugin(this)
            return
        }
        runtime = GamesRuntime(this).also(GamesRuntime::start)
    }

    override fun onDisable() {
        runtime?.close()
        runtime = null
    }
}
