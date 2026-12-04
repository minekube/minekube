package com.minekube.games.runtime

import net.kyori.adventure.text.Component
import net.kyori.adventure.text.format.NamedTextColor
import org.bukkit.plugin.java.JavaPlugin
import org.graalvm.polyglot.Engine
import java.nio.file.Files
import java.nio.file.Path
import kotlin.io.path.extension
import kotlin.io.path.nameWithoutExtension

/**
 * Hosts game bundles. Each `games/<id>.js` file is one installed game with its own JS context.
 * Changing the file swaps the game in place; deleting it uninstalls the game. No restart.
 */
class MinekubeGames : JavaPlugin() {
    private lateinit var engine: Engine
    private lateinit var directory: Path
    private val games = mutableMapOf<String, GameInstance>()

    override fun onEnable() {
        engine = Engine.newBuilder("js").build()
        directory = dataFolder.toPath().resolve("games")
        Files.createDirectories(directory)
        server.scheduler.runTaskTimer(this, Runnable(::sync), 0L, 5L)
        logger.info("Watching $directory for game bundles (JS engine: ${engine.implementationName})")
    }

    override fun onDisable() {
        games.values.forEach(GameInstance::stop)
        games.clear()
        engine.close()
    }

    private fun sync() {
        val bundles = Files.list(directory).use { files ->
            files.filter { it.extension == "js" }.toList().associateBy { it.nameWithoutExtension }
        }
        for (id in games.keys - bundles.keys) {
            games.remove(id)?.stop()
            notify("Uninstalled $id", NamedTextColor.GRAY)
        }
        for ((id, file) in bundles) {
            val modified = Files.getLastModifiedTime(file)
            val current = games[id]
            if (current?.modified == modified) continue
            install(id, file, modified, current)
        }
    }

    private fun install(id: String, file: Path, modified: java.nio.file.attribute.FileTime, current: GameInstance?) {
        val next = GameInstance(this, engine, id, file, modified)
        try {
            next.load()
        } catch (failure: Exception) {
            // Keep the running revision when the new bundle does not even evaluate.
            next.stop()
            games[id] = current ?: next
            current?.modified = modified
            notify("$id: bundle rejected, keeping the previous revision. ${failure.message}", NamedTextColor.RED)
            return
        }
        val state = current?.stop()
        games[id] = next
        try {
            next.start(state)
            notify("${if (current == null) "Installed" else "Reloaded"} $id (${next.revision})", NamedTextColor.GREEN)
        } catch (failure: Exception) {
            notify("$id: start failed. ${failure.message}", NamedTextColor.RED)
        }
    }

    internal fun notify(message: String, color: NamedTextColor) {
        logger.info(message)
        val text = Component.text("[games] ", NamedTextColor.DARK_AQUA).append(Component.text(message, color))
        server.onlinePlayers.filter { it.hasPermission("minekube.games.dev") }.forEach { it.sendMessage(text) }
    }
}
