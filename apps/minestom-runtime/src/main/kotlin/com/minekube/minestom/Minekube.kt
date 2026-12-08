package com.minekube.minestom

import com.minekube.minestom.connector.MinestomConnector
import com.minekube.runtime.BundleThread
import com.minekube.runtime.Bundles
import com.minekube.runtime.Development
import com.minekube.runtime.InGame
import com.minekube.runtime.Platform
import com.minekube.typegen.PlatformTypes
import net.kyori.adventure.text.Component
import net.kyori.adventure.text.format.NamedTextColor
import net.kyori.adventure.text.serializer.legacy.LegacyComponentSerializer
import net.minestom.server.Auth
import net.minestom.server.Git
import net.minestom.server.MinecraftServer
import net.minestom.server.event.Event
import net.minestom.server.event.EventNode
import net.minestom.server.event.player.AsyncPlayerConfigurationEvent
import net.minestom.server.event.player.PlayerSpawnEvent
import net.minestom.server.event.server.ServerListPingEvent
import net.minestom.server.ping.Status
import java.net.InetSocketAddress
import java.nio.file.Files
import java.nio.file.Path
import java.util.Properties
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.TimeUnit
import java.util.logging.Logger

/**
 * The Minekube runtime on Minestom, the server's main program (started by `Launcher`). It hosts game bundles: each
 * `minekube/bundles/<id>.js` is one bundle with its own JS context, swapped on change and removed on delete, as on
 * Paper. Everything else is the game's: Minestom has no worlds of its own, and the runtime makes none; a bundle creates
 * its `Instance`s and puts players in one (`AsyncPlayerConfigurationEvent.setSpawningInstance`).
 *
 * Minestom calls into the server's code from many threads (each instance ticks on its own, each player is read on a
 * virtual thread of its own). Bundles run on one thread of their own, the runtime's (`Minekube Bundles`), as on
 * Velocity: events wait for their handlers there, and every JS function or object Minestom was handed is brought there
 * by the runtime core's `Callbacks`.
 *
 * Where it listens and how players log in is in `server.properties`, with vanilla's keys: `server-ip`, `server-port`,
 * `online-mode`, `motd` (what it answers pings with, `§` codes as Paper reads them, before any game changes it), and
 * `velocity-secret` for a server only the network's Velocity may reach (modern forwarding). With a
 * `minekube/connector.json`, the server is also reachable through Minekube's relays (the connector).
 */
class Minekube private constructor(internal val dataDirectory: Path) : Platform<MinestomHost>, AutoCloseable {
    internal val logger: Logger = Logger.getLogger("Minekube")
    override val bundleThread = BundleThread("Minekube Bundles")
    internal val executor = bundleThread.executor.apply { removeOnCancelPolicy = true }
    private val bundles = Bundles(this, dataDirectory.resolve("bundles"))

    override val bundleClassLoader: ClassLoader get() = javaClass.classLoader

    init {
        writeTypes()
        MinecraftServer.getGlobalEventHandler().addChild(unplaced())
        development()
        executor.scheduleWithFixedDelay({
            try {
                bundles.sync()
            } catch (failure: Exception) {
                logger.warning("Syncing ${bundles.directory} failed: $failure")
            }
        }, 0, 250, TimeUnit.MILLISECONDS)
        logger.info("Watching ${bundles.directory} for game bundles (JS engine: ${bundles.engine.implementationName})")
    }

    /**
     * Minestom fails a player's login with an exception when no listener gave them an `Instance` to spawn in. After
     * every bundle's listeners, this turns that into a kick with a message, and a log line that says what a game must
     * do: the one thing the runtime does about worlds, since it makes none of its own.
     */
    private fun unplaced(): EventNode<Event> = EventNode.all("minekube:unplaced").setPriority(Int.MAX_VALUE).addListener(AsyncPlayerConfigurationEvent::class.java) { event ->
        if (event.spawningInstance != null || !event.player.isOnline) return@addListener
        logger.warning(
            "${event.player.username} has no instance to spawn in: no bundle called setSpawningInstance in " +
                "AsyncPlayerConfigurationEvent. A Minestom game creates its own Instance and puts players in it; disconnecting them.",
        )
        event.player.kick(Component.text("This server has no world for you: no game on it gave you one to join."))
    }

    /**
     * On a development instance ([Development]), says so, and gives the players its host names an operator's permission
     * level (4) as they first spawn: the developer's own account. Minestom's operators are what a game makes of that level.
     */
    private fun development() {
        val development = Development.current
        development.describe()?.let(logger::info)
        if (development.operators.isEmpty()) return
        MinecraftServer.getGlobalEventHandler().addChild(EventNode.all("minekube:development").addListener(PlayerSpawnEvent::class.java) { event ->
            val player = event.player
            if (event.isFirstSpawn && player.uuid in development.operators && player.permissionLevel < 4) {
                player.permissionLevel = 4
                logger.info("Gave ${player.username} permission level 4: MINEKUBE_DEV_OPS names them")
            }
        })
    }

    /**
     * The types of Minestom as this server has it, in `types`: from Minestom's and Adventure's jars on the class path,
     * the ones `mk` generates a project's types from for the same Minestom version (`PlatformTypes.platforms`). Not with
     * `MINEKUBE_TYPES=0`, as in the runtime's image: nobody reads a hosted server's types, and on a fresh `/data` every
     * start would take that time, seconds on a server limited to a few cores.
     */
    private fun writeTypes() {
        if (System.getenv("MINEKUBE_TYPES") == "0") return
        val minestom = PlatformTypes.platforms.getValue("minestom")
        val jars = PlatformTypes.classPath(javaClass.classLoader).filter(minestom::scans)
        if (jars.isEmpty()) return logger.warning("Found no Minestom jars on the class path; no types for this server.")
        try {
            val directory = dataDirectory.resolve("types")
            val took = PlatformTypes.write(directory, minestom.declarations, jars, minestom::includes, javaClass.classLoader)
            if (took != null) logger.info("Wrote the types of Minestom ${Git.version()} to $directory in $took ms")
        } catch (failure: Exception) {
            logger.warning("Writing the server's types failed: $failure")
        }
    }

    override fun isBundleThread(): Boolean = bundleThread.isCurrent()

    /**
     * The runtime's own thread (`Minekube Bundles`), not Minestom's: instances tick on theirs. A long call there holds up
     * what waits for it, the events Minestom waits for (a player's join among them) and chunk generators.
     */
    override val bundleThreadName = "bundle thread"

    /** A tick: what waits for the bundle thread, a join or a chunk, waits no longer than one, which goes unnoticed. */
    override val callBudget = 50L

    override fun runOnBundleThread(task: () -> Unit) {
        try {
            executor.execute { task() }
        } catch (_: RejectedExecutionException) {
            // Shut down: the bundles are gone.
        }
    }

    /**
     * Minestom goes on with what the server's code did as soon as it returns: a chunk is whole once its `Generator`
     * returned, a command ran once its executor did. So a JS function handed to one of Minestom's own interfaces holds
     * the thread that calls it until it ran here. The JDK's interfaces, such as a future's callback, only notify: they
     * are queued.
     */
    override fun waitsFor(type: Class<*>): Boolean = type.name.startsWith("net.minestom.")

    override fun host(id: String) = MinestomHost(this, id)

    override fun log(message: String, failure: Boolean) {
        if (failure) logger.warning(message) else logger.info(message)
    }

    /** From the runtime's thread, as Minestom lets any thread send to a player. */
    override fun show(notice: InGame): Boolean {
        val everyone = Development.current.enabled
        // Minestom's operators: the permission level a game gives a player, 2 and up as vanilla's.
        var seen = false
        for (player in MinecraftServer.getConnectionManager().onlinePlayers) {
            if (!everyone && player.permissionLevel < 2) continue
            seen = true
            when (notice) {
                is InGame.ActionBar -> player.sendActionBar(Component.text(notice.text, NamedTextColor.GREEN))
                is InGame.Chat -> player.sendMessage(Component.text(notice.text, NamedTextColor.RED))
            }
        }
        return seen
    }

    /** Stops every bundle on the bundle thread, from any thread: a game may stop the server from its own command. */
    override fun close() {
        try {
            if (isBundleThread()) bundles.close() else executor.submit { bundles.close() }.get(5, TimeUnit.SECONDS)
        } finally {
            executor.shutdownNow()
        }
    }

    companion object {
        /** What `motd` in `server.properties` has a server answer pings with, as Paper reads it; none without one. */
        internal fun motdOf(settings: Properties): Component? =
            settings.getProperty("motd").orEmpty().ifEmpty { null }?.let(LegacyComponentSerializer.legacySection()::deserialize)

        @JvmStatic
        fun main(args: Array<String>) {
            val settings = Properties()
            val file = Path.of("server.properties")
            if (Files.exists(file)) Files.newBufferedReader(file).use(settings::load)
            val logger = Logger.getLogger("Minekube")
            val secret = settings.getProperty("velocity-secret").orEmpty()
            val auth = when {
                secret.isNotEmpty() -> Auth.Velocity(secret)
                settings.getProperty("online-mode", "true").toBoolean() -> Auth.Online()
                else -> Auth.Offline()
            }
            val server = MinecraftServer.init(auth)
            motdOf(settings)?.let { motd ->
                // First, so a game's listener sees it and may change it, as on Paper.
                MinecraftServer.getGlobalEventHandler().addChild(
                    EventNode.all("minekube:motd").setPriority(Int.MIN_VALUE).addListener(ServerListPingEvent::class.java) { event ->
                        event.status = Status.builder(event.status).description(motd).build()
                    },
                )
            }
            val runtime = Minekube(Files.createDirectories(Path.of("minekube")).toAbsolutePath())
            val host = settings.getProperty("server-ip").orEmpty().ifEmpty { "0.0.0.0" }
            val port = settings.getProperty("server-port", "25565").toInt()
            server.start(InetSocketAddress(host, port))
            logger.info("Minestom ${Git.version()} (Minecraft ${MinecraftServer.VERSION_NAME}) listens on $host:$port, ${auth.javaClass.simpleName.lowercase()} mode")
            val connector = MinestomConnector.startIfConfigured(runtime.dataDirectory, logger)
            // Each step on its own: a failing one must not keep Minestom from closing its connections and threads.
            fun closing(what: String, close: () -> Unit) = try {
                close()
            } catch (failure: Exception) {
                logger.warning("Closing $what failed: $failure")
            }
            MinecraftServer.getSchedulerManager().buildShutdownTask {
                closing("the connector") { connector?.close() }
                closing("the bundles", runtime::close)
            }
        }
    }
}
