package com.minekube.paper

import com.minekube.runtime.Bundles
import com.minekube.runtime.Development
import com.minekube.runtime.InGame
import com.minekube.runtime.Platform
import com.minekube.typegen.PlatformTypes
import net.kyori.adventure.text.Component
import net.kyori.adventure.text.format.NamedTextColor
import org.bukkit.event.EventPriority
import org.bukkit.event.Listener
import org.bukkit.event.player.PlayerJoinEvent
import org.bukkit.plugin.java.JavaPlugin
import org.bukkit.scheduler.BukkitTask
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.StandardCopyOption
import java.time.Duration
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit
import java.util.function.Consumer
import java.util.logging.Level

/**
 * The Minekube plugin on Paper. It hosts game bundles: each `games/<id>.js` file is one installed game with
 * its own JS context. Changing the file swaps the game in place; deleting it uninstalls the game. No restart.
 *
 * With a `connector.json` in the plugin folder, the server is also reachable through Minekube's relays
 * (the connector, `PaperConnector`), once it listens.
 *
 * Both start before Paper loads its worlds ([onLoad]): the connector joins its network and fetches the network's
 * bundles, and the bundles evaluate, while Paper loads the worlds, which takes seconds of a start on a few cores. The
 * bundles start on the first tick; once they did, the connector says the server takes players.
 */
class Minekube : JavaPlugin(), Platform<PaperHost> {
    private lateinit var bundles: Bundles<PaperHost>
    private var connector: ServerConnector? = null
    /** Syncs the bundles until the server ticks, which then does. */
    private var early: ScheduledExecutorService? = null
    /** What the bundle thread is to run once the server ticks; null from then on. */
    private var waiting: MutableList<() -> Unit>? = mutableListOf()
    private val waitingLock = Any()
    /** How long the server waits for the bundles pending at its first tick before it takes players all the same. */
    private val readyWithin = Duration.ofSeconds(60)

    override val bundleClassLoader: ClassLoader get() = javaClass.classLoader

    override fun onLoad() {
        bundles = Bundles(this, dataFolder.toPath().resolve("games"))
        startConnector()
        // Until onEnable, only this thread syncs; the main thread loads worlds meanwhile.
        early = Executors.newSingleThreadScheduledExecutor { task -> Thread(task, "minekube-bundle-sync").apply { isDaemon = true } }
            .apply { scheduleWithFixedDelay(::syncEarly, 0, 250, TimeUnit.MILLISECONDS) }
    }

    /** A sync before the server ticks; one that fails (a file gone while read) leaves the next to try again. */
    private fun syncEarly() {
        try {
            bundles.sync()
        } catch (failure: Exception) {
            logger.log(Level.WARNING, "Syncing the game bundles failed", failure)
        }
    }

    override fun onEnable() {
        writeTypes()
        development()
        // The main thread syncs from now on: once the early syncs are done, never at the same time as one.
        early?.let {
            it.shutdown()
            it.awaitTermination(1, TimeUnit.MINUTES)
        }
        early = null
        server.scheduler.runTaskTimer(this, Runnable(bundles::sync), 0L, 5L)
        logger.info("Watching ${bundles.directory} for game bundles (JS engine: ${bundles.engine.implementationName})")
        // The first tick: the bundles that evaluated meanwhile start, each on its own, so one that fails stops none
        // of the others; from now on tasks go to the scheduler.
        server.scheduler.runTask(this, Runnable {
            val tasks = synchronized(waitingLock) { waiting.also { waiting = null } }
            try {
                tasks?.forEach { task ->
                    try {
                        task()
                    } catch (failure: Exception) {
                        logger.log(Level.SEVERE, "A task for the game bundles failed", failure)
                    }
                }
            } finally {
                listenOnceStarted()
            }
        })
    }

    /**
     * Says the server takes players once the bundles that were pending at the first tick started or were rejected,
     * checked every tick, so a player who joins finds its game running; a bundle saved later delays nothing. After
     * [readyWithin] it says so anyway, with a warning naming the bundles still loading.
     */
    private fun listenOnceStarted() {
        val connector = connector ?: return
        val waitingFor = bundles.pending()
        val since = System.nanoTime()
        server.scheduler.runTaskTimer(this, Consumer<BukkitTask> { task ->
            val pending = bundles.pending()
            val left = waitingFor.filter { (id, revision) -> pending[id] == revision }.keys
            val overdue = System.nanoTime() - since >= readyWithin.toNanos()
            if (left.isNotEmpty() && !overdue) return@Consumer
            task.cancel()
            if (left.isNotEmpty()) {
                logger.warning("Taking players although the game bundles ${left.sorted().joinToString()} have not started after ${readyWithin.seconds} s")
            }
            connector.listening()
        }, 0L, 1L)
    }

    /**
     * A development instance ([Development]) says so in the log, and makes the players `MINEKUBE_DEV_OPS` names
     * operators when they join. Who it made one is recorded in `dev-ops`: at every start, also as production runs it,
     * those the setting no longer names are no operators any more, as when `mk` is logged in as someone else.
     */
    private fun development() {
        val development = Development.current
        development.describe()?.let(logger::info)
        val record = dataFolder.toPath().resolve("dev-ops")
        // A record it cannot read or write costs the revocation, never the plugin.
        val kept = runCatching {
            val made = madeOperators(record)
            for (uuid in made - development.operators) {
                val player = server.getOfflinePlayer(uuid)
                if (!player.isOp) continue
                player.isOp = false
                logger.info("${player.name ?: uuid} is no operator any more: MINEKUBE_DEV_OPS no longer names them")
            }
            made.intersect(development.operators).also { writeOperators(record, it) }
        }.getOrElse {
            logger.warning("Could not take back the operators a development instance made ($record): $it")
            emptySet()
        }.toMutableSet()
        if (development.operators.isEmpty()) return
        server.pluginManager.registerEvent(PlayerJoinEvent::class.java, object : Listener {}, EventPriority.LOWEST, { _, event ->
            val player = (event as PlayerJoinEvent).player
            if (player.uniqueId in development.operators && !player.isOp) {
                player.isOp = true
                kept += player.uniqueId
                logger.info("Made ${player.name} an operator: MINEKUBE_DEV_OPS names them")
                runCatching { writeOperators(record, kept) }.onFailure {
                    logger.warning("Could not record ${player.name} as an operator a development instance made ($record), so it cannot take that back: $it")
                }
            }
        }, this)
    }

    /** The operators a development instance made, as [writeOperators] recorded them in [file]. */
    private fun madeOperators(file: Path): Set<UUID> =
        if (!Files.exists(file)) emptySet()
        else Files.readAllLines(file).mapNotNull { line -> runCatching { UUID.fromString(line.trim()) }.getOrNull() }.toSet()

    /** Records [operators] in [file], whole or not at all: a half-written file would forget whom to revoke. */
    private fun writeOperators(file: Path, operators: Set<UUID>) {
        if (operators.isEmpty()) {
            Files.deleteIfExists(file)
            return
        }
        Files.createDirectories(file.parent)
        val partial = file.resolveSibling("${file.fileName}.partial")
        Files.write(partial, operators.map(UUID::toString).sorted())
        Files.move(partial, file, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE)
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

    /** Paper listens already when it loads plugins; the connector says it takes players only once [ServerConnector.listening]. */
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
                .newInstance(this, config) as ServerConnector
        } catch (failure: Exception) {
            logger.severe("The connector did not start: ${(failure as? java.lang.reflect.InvocationTargetException)?.targetException ?: failure}")
            null
        }
    }

    override fun onDisable() {
        early?.shutdownNow()
        connector?.close()
        bundles.close()
    }

    override fun host(id: String) = PaperHost(this, id)

    override fun isBundleThread(): Boolean = server.isPrimaryThread

    /** The server's main thread: a long call there holds up the tick. */
    override val bundleThreadName = "main thread"

    /** A fifth of the server's 50 ms tick, which the server's own work needs too. */
    override val callBudget = 10L

    override fun runOnBundleThread(task: () -> Unit) {
        synchronized(waitingLock) { waiting?.let { return it.plusAssign(task) } }
        if (isEnabled) server.scheduler.runTask(this, Runnable(task))
    }

    override fun log(message: String, failure: Boolean) {
        if (failure) logger.warning(message) else logger.info(message)
    }

    /** On the server thread, where players are; before the server ticks nobody is on, so nobody misses one. */
    override fun show(notice: InGame): Boolean {
        // Before the server is up, as when Paper syncs the bundles early, there is nobody to show it to.
        if (!server.isPrimaryThread) {
            if (!isEnabled) return false
            server.scheduler.runTask(this, Runnable { show(notice) })
            return true
        }
        val everyone = Development.current.enabled
        var seen = false
        for (player in server.onlinePlayers) {
            if (!everyone && !player.hasPermission("minekube.dev")) continue
            seen = true
            when (notice) {
                is InGame.ActionBar -> player.sendActionBar(Component.text(notice.text, NamedTextColor.GREEN))
                is InGame.Chat -> player.sendMessage(Component.text(notice.text, NamedTextColor.RED))
            }
        }
        return seen
    }
}

/** The connector as the plugin drives it (`PaperConnector`, which loads only on Java 22 and newer). */
interface ServerConnector : AutoCloseable {
    /** The server takes players now: it ticks, and the bundles it found by then started. */
    fun listening()
}
