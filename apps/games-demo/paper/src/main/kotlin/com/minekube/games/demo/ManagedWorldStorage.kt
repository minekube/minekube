package com.minekube.games.demo

import org.bukkit.Server
import org.bukkit.World
import org.bukkit.WorldCreator
import java.io.IOException
import java.nio.channels.FileChannel
import java.nio.channels.OverlappingFileLockException
import java.nio.file.FileAlreadyExistsException
import java.nio.file.FileVisitResult
import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.nio.file.Path
import java.nio.file.SimpleFileVisitor
import java.nio.file.StandardCopyOption.ATOMIC_MOVE
import java.nio.file.StandardOpenOption.CREATE_NEW
import java.nio.file.StandardOpenOption.WRITE
import java.nio.file.attribute.BasicFileAttributes
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.logging.Logger

internal const val WORLD_NAME = "^[a-z0-9][a-z0-9_-]{0,31}$"

/** Storage boundary for the selected Paper world lifecycle. Inputs are world names, never paths. */
internal class ManagedWorldStorage(private val server: Server, private val logger: Logger) {
    private val marker = ".minekube-games-world"
    private val namePattern = Regex(WORLD_NAME)
    private val deleting = ConcurrentHashMap.newKeySet<String>()

    fun create(creator: WorldCreator, createNative: () -> World?): World {
        val name = creator.name()
        val path = worldPath(name)
        require(name !in deleting) { "Deletion of '$name' is still in progress." }
        require(server.getWorld(name) == null) { "A world named '$name' is already loaded." }
        require(Files.notExists(trash(path), NOFOLLOW_LINKS)) { "Retry deleting '$name' before creating it again." }
        try {
            Files.createDirectory(path)
        } catch (_: FileAlreadyExistsException) {
            throw IllegalArgumentException("A world or directory named '$name' already exists.")
        } catch (failure: IOException) {
            throw storageFailure("Could not reserve storage for '$name'.", failure)
        }

        try {
            val identity = directoryIdentity(path)
            val world = requireNotNull(createNative()) { "Paper returned no world" }
            require(world.name == name && world.worldFolder.toPath().toRealPath() == path &&
                identity == directoryIdentity(path)) {
                "Paper returned a world outside the reserved directory"
            }
            Files.writeString(path.resolve(marker), "${world.uid}\n$identity", CREATE_NEW)
            return world
        } catch (failure: Exception) {
            // Once Paper touches the directory it may still hold it open. Roll back only an empty reservation.
            if (server.getWorld(name) == null && runCatching { Files.delete(path) }.isSuccess) {
                throw storageFailure("Paper could not create '$name'. The reservation was removed.", failure)
            }
            throw storageFailure("Paper could not finish creating '$name'. Its data was preserved for inspection.", failure)
        }
    }

    fun owned(name: String): WorldRef {
        val path = worldPath(name)
        val uuid = readOwner(if (Files.notExists(path, NOFOLLOW_LINKS)) trash(path) else path, name)
        val live = server.getWorld(name)
        val byId = server.getWorld(uuid)
        if (live != null || byId != null) {
            require(live != null && live == byId && live.worldFolder.toPath().toRealPath() == path) {
                "The loaded world '$name' does not match the owned world."
            }
        }
        return WorldRef(uuid.toString())
    }

    // Verify and detach on tick so Paper cannot reload or join the directory between the check and the move.
    // The recursive cleanup works only on the detached, privately named directory, off tick.
    fun delete(name: String): CompletableFuture<ActionResult> {
        val path = worldPath(name)
        val trash = trash(path)
        require(name !in deleting) { "Deletion of '$name' is still in progress." }
        val uuid = UUID.fromString(owned(name).uuid)
        require(server.getWorld(name) == null && server.getWorld(uuid) == null &&
            (!Files.exists(path, NOFOLLOW_LINKS) || server.worlds.none { Files.isSameFile(it.worldFolder.toPath(), path) })) {
            "World '$name' is still loaded."
        }
        if (!Files.notExists(path, NOFOLLOW_LINKS)) {
            require(Files.notExists(trash, NOFOLLOW_LINKS)) { "An earlier deletion of '$name' is still pending." }
            detach(path, trash, name)
        }
        check(deleting.add(name))
        return CompletableFuture.supplyAsync {
            try {
                removeDetached(trash)
                ActionResult(1)
            } catch (failure: IOException) {
                throw storageFailure("World '$name' was detached, but cleanup did not finish. Retry deletion.", failure)
            } finally {
                deleting.remove(name)
            }
        }
    }

    private fun worldPath(name: String): Path {
        require(namePattern.matches(name)) { "Invalid world name." }
        val primary = server.worlds.firstOrNull()?.name
        require(primary == null || name !in listOf(primary, "${primary}_nether", "${primary}_the_end")) {
            "'$name' is reserved for a default Paper world."
        }
        return server.worldContainer.toPath().toRealPath().resolve(name)
    }

    private fun trash(path: Path): Path = path.resolveSibling(".minekube-games-delete-${path.fileName}")

    private fun detach(path: Path, trash: Path, name: String) {
        try {
            // Paper releases session.lock on unload. Require the lock even if no live World is registered.
            FileChannel.open(path.resolve("session.lock"), WRITE, NOFOLLOW_LINKS).use { channel ->
                val lock = try {
                    channel.tryLock()
                } catch (_: OverlappingFileLockException) {
                    null
                }
                requireNotNull(lock) { "Paper still has storage for '$name' open. Retry deletion after it is closed." }
                lock.use { Files.move(path, trash, ATOMIC_MOVE) }
            }
        } catch (failure: IOException) {
            throw storageFailure("Could not detach '$name'. Retry deletion.", failure)
        }
    }

    private fun directoryIdentity(path: Path): String {
        val attributes = Files.readAttributes(path, BasicFileAttributes::class.java, NOFOLLOW_LINKS)
        require(attributes.isDirectory) { "Managed storage must be a real directory." }
        return "${attributes.fileKey() ?: attributes.creationTime()}"
    }

    private fun readOwner(path: Path, name: String): UUID {
        val receipt = path.resolve(marker)
        require(Files.isDirectory(path, NOFOLLOW_LINKS) && Files.isRegularFile(receipt, NOFOLLOW_LINKS)) {
            "World '$name' was not created by this feature."
        }
        val (uuid, identity) = try {
            val lines = Files.readString(receipt).lineSequence().toList()
            require(lines.size == 2) { "Invalid world ownership receipt." }
            UUID.fromString(lines[0]) to lines[1]
        } catch (failure: IOException) {
            throw storageFailure("Could not verify ownership of '$name'.", failure)
        }
        require(identity == directoryIdentity(path)) { "The directory for '$name' no longer matches owned storage." }
        return uuid
    }

    private fun removeDetached(path: Path) {
        val receipt = path.resolve(marker)
        Files.walkFileTree(path, object : SimpleFileVisitor<Path>() {
            override fun visitFile(file: Path, attrs: BasicFileAttributes): FileVisitResult {
                if (file != receipt) Files.delete(file)
                return FileVisitResult.CONTINUE
            }

            override fun postVisitDirectory(dir: Path, failure: IOException?): FileVisitResult {
                if (failure != null) throw failure
                if (dir == path) Files.delete(receipt)
                Files.delete(dir)
                return FileVisitResult.CONTINUE
            }
        })
    }

    private fun storageFailure(message: String, failure: Exception): IllegalArgumentException {
        logger.warning("$message $failure")
        return IllegalArgumentException(message, failure)
    }
}
