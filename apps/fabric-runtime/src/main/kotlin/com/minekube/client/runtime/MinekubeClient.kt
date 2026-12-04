package com.minekube.client.runtime

import com.minekube.runtime.Bundles
import com.minekube.runtime.Platform
import net.fabricmc.api.ClientModInitializer
import net.fabricmc.fabric.api.client.event.lifecycle.v1.ClientTickEvents
import net.fabricmc.loader.api.FabricLoader
import net.minecraft.client.Minecraft
import org.lwjgl.sdl.SDLVideo
import java.util.logging.Logger

/**
 * Hosts JS bundles in the Minecraft client. Each `minekube/bundles/<id>.js` in the game directory is
 * one bundle with its own JS context, swapped on change and removed on delete, like games on a server.
 * Bundles run on the client thread, once per client tick, and call the client's own API.
 */
class MinekubeClient : ClientModInitializer, Platform<ClientHost> {
    internal val logger: Logger = Logger.getLogger("Minekube")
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
        hosts.toList().forEach(ClientHost::tick)
    }

    override fun host(id: String) = ClientHost(this, id).also(hosts::add)

    internal fun forget(host: ClientHost) = hosts.remove(host)

    override fun notify(message: String, failure: Boolean) {
        if (failure) logger.warning(message) else logger.info(message)
    }
}
