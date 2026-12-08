package com.minekube.client.runtime

import com.minekube.runtime.Bundles
import com.minekube.runtime.Platform
import net.fabricmc.api.ClientModInitializer
import net.fabricmc.fabric.api.client.event.lifecycle.v1.ClientTickEvents
import net.fabricmc.loader.api.FabricLoader
import net.minecraft.client.Minecraft
import org.slf4j.LoggerFactory
import java.util.logging.Handler
import java.util.logging.Level
import java.util.logging.LogRecord
import java.util.logging.Logger

/**
 * Hosts JS bundles in the Minecraft client. Each `minekube/bundles/<id>.js` in the game directory is
 * one bundle with its own JS context, swapped on change and removed on delete, like games on a server.
 * Bundles run on the client thread, once per client tick, and call the client's own API. With
 * `MINEKUBE_NO_BUNDLES=1` it hosts none: a client playing as a person's account (`mk client --account`) runs no
 * code but Minecraft's, since a bundle could read the account's token.
 */
class MinekubeClient : ClientModInitializer, Platform<ClientHost> {
    internal val logger: Logger = Logger.getLogger("Minekube").apply {
        // Into the client's own log (`logs/latest.log`), next to Minecraft's messages, instead of stderr.
        useParentHandlers = false
        addHandler(Slf4jHandler)
    }
    private val hosts = mutableListOf<ClientHost>()
    private var bundles: Bundles<ClientHost>? = null
    private var ticks = 0L

    override val bundleClassLoader: ClassLoader get() = javaClass.classLoader

    override fun onInitializeClient() {
        if (System.getenv("MINEKUBE_NO_BUNDLES") == "1") {
            logger.info("Hosting no bundles: this client plays as an account")
            return
        }
        val watched = Bundles(this, FabricLoader.getInstance().gameDir.resolve("minekube/bundles"))
        bundles = watched
        logger.info("Watching ${watched.directory} for bundles (JS engine: ${watched.engine.implementationName})")
        ClientTickEvents.END_CLIENT_TICK.register(ClientTickEvents.EndTick { tick() })
    }

    private fun tick() {
        if (ticks++ % 5 == 0L) bundles?.sync()
        val sections = ChangedSections.drain()
        if (sections.isNotEmpty()) hosts.toList().forEach { it.sectionsChanged(sections) }
        hosts.toList().forEach(ClientHost::tick)
    }

    override fun host(id: String) = ClientHost(this, id).also(hosts::add)

    internal fun forget(host: ClientHost) = hosts.remove(host)

    override fun isBundleThread(): Boolean = Minecraft.getInstance().isSameThread

    /** The client's main thread, Minecraft's `Render thread`: a long call there holds up its frames and its tick. */
    override val bundleThreadName = "render thread"

    /** Well under a frame, 16.7 ms at 60 frames a second, which the client's own drawing needs too. */
    override val callBudget = 10L

    override fun runOnBundleThread(task: () -> Unit) = Minecraft.getInstance().execute(task)

    override fun log(message: String, failure: Boolean) {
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
