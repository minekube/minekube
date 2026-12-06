package com.minekube.connector

import java.lang.foreign.Arena
import java.lang.foreign.FunctionDescriptor
import java.lang.foreign.Linker
import java.lang.foreign.MemorySegment
import java.lang.foreign.SymbolLookup
import java.lang.foreign.ValueLayout.ADDRESS
import java.lang.foreign.ValueLayout.JAVA_BYTE
import java.lang.foreign.ValueLayout.JAVA_INT
import java.lang.foreign.ValueLayout.JAVA_LONG
import java.lang.foreign.ValueLayout.JAVA_SHORT
import java.lang.invoke.MethodHandle
import java.lang.invoke.MethodHandles
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.StandardCopyOption

/**
 * The connector's C ABI (`packages/connector/src/ffi.rs`) bound through FFM. One native library per
 * process; the callbacks are static and go to [Connector]'s companion.
 */
internal class Native private constructor(symbols: SymbolLookup) {
    private val start = downcall(symbols, "mk_start", FunctionDescriptor.of(ADDRESS, ADDRESS, JAVA_LONG, ADDRESS, JAVA_LONG, ADDRESS, JAVA_LONG, ADDRESS, JAVA_LONG, ADDRESS, ADDRESS, ADDRESS, ADDRESS, ADDRESS, ADDRESS, JAVA_LONG))
    private val id = downcall(symbols, "mk_id", FunctionDescriptor.of(JAVA_LONG, ADDRESS, ADDRESS, JAVA_LONG))
    private val servers = downcall(symbols, "mk_servers", FunctionDescriptor.of(JAVA_LONG, ADDRESS, ADDRESS, JAVA_LONG))
    // Short and called for every packet: critical, which also lets it read a heap buffer in place.
    private val write = downcall(symbols, "mk_write", FunctionDescriptor.of(JAVA_INT, ADDRESS, JAVA_LONG, ADDRESS, JAVA_LONG), Linker.Option.critical(true))
    private val pause = downcall(symbols, "mk_pause", FunctionDescriptor.ofVoid(ADDRESS, JAVA_LONG))
    private val resume = downcall(symbols, "mk_resume", FunctionDescriptor.ofVoid(ADDRESS, JAVA_LONG))
    private val close = downcall(symbols, "mk_close", FunctionDescriptor.ofVoid(ADDRESS, JAVA_LONG))
    private val stop = downcall(symbols, "mk_stop", FunctionDescriptor.ofVoid(ADDRESS))
    private val report = downcall(symbols, "mk_report", FunctionDescriptor.ofVoid(ADDRESS, JAVA_INT, JAVA_INT, JAVA_INT))
    private val token = downcall(symbols, "mk_token", FunctionDescriptor.of(JAVA_LONG, ADDRESS, ADDRESS, JAVA_LONG, ADDRESS, JAVA_LONG, ADDRESS, JAVA_LONG))

    /** Starts the connector with `config` (JSON), its paths relative to `directory`; fails with the connector's message. */
    fun start(config: String, directory: Path, platform: String, version: String): MemorySegment = Arena.ofConfined().use { arena ->
        val configBytes = config.toByteArray()
        val directoryBytes = directory.toString().toByteArray()
        val platformBytes = platform.toByteArray()
        val versionBytes = version.toByteArray()
        val error = arena.allocate(1024)
        val handle = start.invokeExact(
            arena.allocateFrom(JAVA_BYTE, *configBytes), configBytes.size.toLong(),
            arena.allocateFrom(JAVA_BYTE, *directoryBytes), directoryBytes.size.toLong(),
            arena.allocateFrom(JAVA_BYTE, *platformBytes), platformBytes.size.toLong(),
            arena.allocateFrom(JAVA_BYTE, *versionBytes), versionBytes.size.toLong(),
            upcall("onSession", FunctionDescriptor.ofVoid(JAVA_LONG, ADDRESS, JAVA_LONG, JAVA_SHORT, ADDRESS, JAVA_LONG)),
            upcall("onData", FunctionDescriptor.ofVoid(JAVA_LONG, ADDRESS, JAVA_LONG)),
            upcall("onWritable", FunctionDescriptor.ofVoid(JAVA_LONG)),
            upcall("onClosed", FunctionDescriptor.ofVoid(JAVA_LONG, ADDRESS, JAVA_LONG)),
            upcall("onLog", FunctionDescriptor.ofVoid(JAVA_INT, ADDRESS, JAVA_LONG)),
            error, error.byteSize(),
        ) as MemorySegment
        check(handle != MemorySegment.NULL) { error.getString(0) }
        handle
    }

    fun id(handle: MemorySegment): String = text(id, handle)

    /** Lines of `<name> <port>`. */
    fun servers(handle: MemorySegment): String = text(servers, handle)

    /** 1: keep reading; 0: the queue is full, wait for `onWritable`; -1: the session is gone. */
    fun write(handle: MemorySegment, session: Long, bytes: MemorySegment, len: Long): Int = write.invokeExact(handle, session, bytes, len) as Int

    fun pause(handle: MemorySegment, session: Long, paused: Boolean) {
        if (paused) pause.invokeExact(handle, session) as Unit else resume.invokeExact(handle, session) as Unit
    }

    fun close(handle: MemorySegment, session: Long) {
        close.invokeExact(handle, session) as Unit
    }

    fun stop(handle: MemorySegment) {
        stop.invokeExact(handle) as Unit
    }

    /** The platform's own count of players and slots (0: no limit), and whether it takes players. */
    fun report(handle: MemorySegment, ready: Boolean, players: Int, maxPlayers: Int) {
        report.invokeExact(handle, if (ready) 1 else 0, players, maxPlayers) as Unit
    }

    /**
     * A token for `audience` signed with the instance's key; null while the instance belongs to no network. Throws
     * with the connector's reason otherwise, such as a blank audience, which the bundle gets as `TokenFailed`.
     */
    fun token(handle: MemorySegment, audience: String, capacity: Long = 16 * 1024): String? = Arena.ofConfined().use { arena ->
        val audienceBytes = audience.toByteArray()
        val buffer = arena.allocate(capacity)
        val error = arena.allocate(1024)
        val len = token.invokeExact(handle, arena.allocateFrom(JAVA_BYTE, *audienceBytes), audienceBytes.size.toLong(), buffer, buffer.byteSize(), error, error.byteSize()) as Long
        when {
            len == -2L -> null
            len == -1L -> throw IllegalArgumentException(error.getString(0))
            // Longer than the buffer, with many labels: once more, with room for it.
            len <= -3L && capacity < -3L - len -> token(handle, audience, -3L - len)
            len < 0 -> throw IllegalStateException("the connector's token did not fit")
            else -> String(buffer.asSlice(0, len).toArray(JAVA_BYTE))
        }
    }

    private fun text(call: MethodHandle, handle: MemorySegment): String = Arena.ofConfined().use { arena ->
        val buffer = arena.allocate(64 * 1024)
        val len = call.invokeExact(handle, buffer, buffer.byteSize()) as Long
        check(len >= 0) { "the connector's answer did not fit" }
        String(buffer.asSlice(0, len).toArray(JAVA_BYTE))
    }

    companion object {
        private val linker = Linker.nativeLinker()
        private var loaded: Native? = null

        /** Loads the library shipped in this jar for this machine, copied into `directory/natives`. */
        @Synchronized
        fun load(directory: Path): Native {
            loaded?.let { return it }
            val file = System.mapLibraryName("minekube_connector")
            val resource = "natives/${platform()}/$file"
            val bytes = Native::class.java.classLoader.getResourceAsStream(resource)?.use { it.readAllBytes() }
                ?: throw IllegalStateException("This build has no connector for ${platform()} ($resource)")
            val target = Files.createDirectories(directory.resolve("natives")).resolve(file)
            if (!Files.exists(target) || !Files.readAllBytes(target).contentEquals(bytes)) {
                val temporary = Files.createTempFile(target.parent, file, ".tmp")
                Files.write(temporary, bytes)
                Files.move(temporary, target, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE)
            }
            return Native(SymbolLookup.libraryLookup(target, Arena.global())).also { loaded = it }
        }

        /** `<os>-<arch>` as the build names the folders under `natives/`. */
        fun platform(): String {
            val os = System.getProperty("os.name").lowercase()
            val arch = System.getProperty("os.arch").lowercase()
            val osName = if ("mac" in os) "macos" else if ("win" in os) "windows" else "linux"
            val archName = when (arch) {
                "amd64", "x86_64" -> "x86_64"
                "aarch64", "arm64" -> "aarch64"
                else -> arch
            }
            return "$osName-$archName"
        }

        private fun downcall(symbols: SymbolLookup, name: String, descriptor: FunctionDescriptor, vararg options: Linker.Option): MethodHandle =
            linker.downcallHandle(symbols.find(name).orElseThrow { IllegalStateException("$name is missing") }, descriptor, *options)

        private fun upcall(name: String, descriptor: FunctionDescriptor): MemorySegment =
            linker.upcallStub(MethodHandles.lookup().findStatic(Connector::class.java, name, descriptor.toMethodType()), descriptor, Arena.global())
    }
}
