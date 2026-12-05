package com.minekube.client.runtime

import com.minekube.runtime.Bundles
import com.minekube.runtime.Platform
import net.fabricmc.api.ClientModInitializer
import net.fabricmc.fabric.api.client.event.lifecycle.v1.ClientTickEvents
import net.fabricmc.loader.api.FabricLoader
import net.minecraft.client.Minecraft
import org.lwjgl.sdl.SDLVideo
import org.slf4j.LoggerFactory
import java.util.logging.Handler
import java.util.logging.Level
import java.util.logging.LogRecord
import java.util.logging.Logger

/**
 * Hosts JS bundles in the Minecraft client. Each `minekube/bundles/<id>.js` in the game directory is
 * one bundle with its own JS context, swapped on change and removed on delete, like games on a server.
 * Bundles run on the client thread, once per client tick, and call the client's own API.
 */
class MinekubeClient : ClientModInitializer, Platform<ClientHost> {
    internal val logger: Logger = Logger.getLogger("Minekube").apply {
        // Into the client's own log (`logs/latest.log`), next to Minecraft's messages, instead of stderr.
        useParentHandlers = false
        addHandler(Slf4jHandler)
    }
    private val hosts = mutableListOf<ClientHost>()
    private lateinit var bundles: Bundles<ClientHost>
    private var ticks = 0L

    override val bundleClassLoader: ClassLoader get() = javaClass.classLoader

    override fun onInitializeClient() {
        bundles = Bundles(this, FabricLoader.getInstance().gameDir.resolve("minekube/bundles"))
        logger.info("Watching ${bundles.directory} for bundles (JS engine: ${bundles.engine.implementationName})")
        ClientTickEvents.END_CLIENT_TICK.register(ClientTickEvents.EndTick { client -> tick(client) })
    }

    private fun tick(client: Minecraft) {
        // Automated runs need no window on screen; the client keeps ticking and rendering without it.
        if (ticks == 0L && System.getenv("MINEKUBE_HIDE_WINDOW") == "1") SDLVideo.SDL_HideWindow(client.window.handle())
        if (ticks++ % 5 == 0L) bundles.sync()
        val sections = ChangedSections.drain()
        if (sections.isNotEmpty()) hosts.toList().forEach { it.sectionsChanged(sections) }
        hosts.toList().forEach(ClientHost::tick)
    }

    override fun host(id: String) = ClientHost(this, id).also(hosts::add)

    internal fun forget(host: ClientHost) = hosts.remove(host)

    override fun isBundleThread(): Boolean = Minecraft.getInstance().isSameThread

    override fun runOnBundleThread(task: () -> Unit) = Minecraft.getInstance().execute(task)

    override fun notify(message: String, failure: Boolean) {
        if (failure) logger.warning(message) else logger.info(message)
    }
}

/** Forwards the runtime core's java.util.logging records to SLF4J, which Minecraft logs through. */
private object Slf4jHandler : Handler() {
    private val target = LoggerFactory.getLogger("Minekube")

    override fun publish(record: LogRecord) {
        val message = record.message
        when {
            record.level.intValue() >= Level.SEVERE.intValue() -> target.error(message, record.thrown)
            record.level.intValue() >= Level.WARNING.intValue() -> target.warn(message, record.thrown)
            else -> target.info(message, record.thrown)
        }
    }

    override fun flush() {}

    override fun close() {}
}
