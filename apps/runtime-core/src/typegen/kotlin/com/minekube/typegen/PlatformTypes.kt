package com.minekube.typegen

import java.net.URLClassLoader
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.StandardCopyOption
import java.security.MessageDigest
import kotlin.system.exitProcess

/**
 * The types of a platform, generated from the jars that platform loads: where a runtime runs, from its own server
 * (`writeTypes` in the Paper and Velocity runtimes), and without a server through [main], which `mk` calls with the
 * jars of exactly the version a project names. Both scan the same jars of a platform ([Selection]) with the same
 * generator, so the same server build gives the same types. Nothing of the platform's API ships with Minekube.
 * Written again only when the scanned jars or the generator change.
 */
object PlatformTypes {
    /** Which of a platform's jars a game can call, and which of their classes: the API, not the server. */
    class Selection(val declarations: String, private val jar: Regex, private val packages: List<String>) {
        fun scans(jar: Path) = this.jar.matches(jar.fileName.toString())

        fun includes(name: String) = packages.isEmpty() || packages.any(name::startsWith)
    }

    /**
     * The platforms by name: Paper's API jars among the server's libraries, the API packages of Velocity's one jar, and
     * Minestom with Adventure among the libraries a Minestom server loads (Minestom is a library: all of it is API).
     */
    val platforms = mapOf(
        "paper" to Selection("paper.d.ts", Regex("^(paper-api|adventure-[a-z-]+|examination-api|brigadier|joml)-.*\\.jar$"), emptyList()),
        "velocity" to Selection(
            "velocity.d.ts",
            Regex("^velocity-.*\\.jar$"),
            listOf("com.velocitypowered.api.", "com.mojang.brigadier.", "net.kyori.adventure.", "net.kyori.examination."),
        ),
        "minestom" to Selection("minestom.d.ts", Regex("^(minestom|adventure-[a-z-]+)-[0-9].*\\.jar$"), emptyList()),
    )

    /**
     * Generates a platform's types without its server: `<platform> <directory> <jar>... [--plugin <jar>]...`, the jars
     * being everything the platform loads (for Paper the libraries its server jar carries, for Velocity its jar, for
     * Minestom its jar and its libraries). Scans those the platform's [Selection] names, and every class of each
     * `--plugin` jar (the API another plugin on the server publishes), loads them with the others, and writes into
     * `directory` as a runtime does.
     */
    @JvmStatic
    fun main(args: Array<String>) {
        val selection = platforms[args.getOrNull(0)]
        if (selection == null || args.size < 3) {
            System.err.println("Usage: PlatformTypes <${platforms.keys.joinToString("|")}> <directory> <jar>... [--plugin <jar>]...")
            exitProcess(2)
        }
        val rest = args.drop(2)
        val plugins = rest.zipWithNext().filter { (flag, _) -> flag == "--plugin" }.map { (_, jar) -> Path.of(jar) }
        val jars = rest.filterIndexed { index, arg -> arg != "--plugin" && rest.getOrNull(index - 1) != "--plugin" }.map(Path::of)
        val scanned = jars.filter(selection::scans)
        if (scanned.isEmpty()) {
            System.err.println("None of the jars is ${args[0]}'s API")
            exitProcess(1)
        }
        val pluginClasses = plugins.flatMap(::classNames).toSet()
        // Only the platform's jars, the plugins' and the JDK: none of the generator's own libraries are visible to its classes.
        URLClassLoader((jars + plugins).map { it.toUri().toURL() }.toTypedArray(), ClassLoader.getPlatformClassLoader()).use { loader ->
            val directory = Path.of(args[1])
            val took = write(directory, selection.declarations, scanned + plugins, { selection.includes(it) || it in pluginClasses }, loader)
            println(if (took == null) "The types in $directory are up to date" else "Wrote the types to $directory in $took ms")
        }
    }

    /**
     * Writes `<directory>/<declarations>`, `index.d.ts` and `schemas.ts` for the classes in `jars` that `include`
     * accepts, as `loader` loads them, unless the directory holds them for these jars and this runtime already.
     * Returns how long it took, or null when nothing changed.
     */
    fun write(directory: Path, declarations: String, jars: List<Path>, include: (String) -> Boolean, loader: ClassLoader): Long? {
        val key = (jars.map { it.fileName.toString() }.sorted() + runtimeDigest()).joinToString("\n")
        val stamp = directory.resolve("generated-for")
        if (Files.exists(stamp) && Files.readString(stamp) == key) return null
        val started = System.nanoTime()
        val parent = Files.createDirectories(directory.toAbsolutePath().parent)
        val temporary = Files.createTempDirectory(parent, ".types-")
        generate(jars.flatMap(::classNames).filter(include), loader, temporary.resolve(declarations))
        Files.writeString(temporary.resolve("generated-for"), key)
        if (Files.exists(directory)) Files.walk(directory).use { paths -> paths.sorted(Comparator.reverseOrder()).forEach(Files::delete) }
        Files.move(temporary, directory, StandardCopyOption.ATOMIC_MOVE)
        return (System.nanoTime() - started) / 1_000_000
    }

    /** Every jar on the class path of `loader` and its parents, and the JVM's own class path. */
    fun classPath(loader: ClassLoader?): List<Path> {
        val jars = linkedSetOf<Path>()
        generateSequence(loader) { it.parent }.filterIsInstance<URLClassLoader>().forEach { classLoader ->
            classLoader.urLs.filter { it.protocol == "file" }.forEach { jars.add(Path.of(it.toURI())) }
        }
        System.getProperty("java.class.path").orEmpty().split(java.io.File.pathSeparator).filter { it.isNotEmpty() }.forEach { jars.add(Path.of(it)) }
        return jars.filter { it.toString().endsWith(".jar") && Files.isRegularFile(it) }
    }

    /** The jar that holds `type`. */
    fun jarOf(type: Class<*>): Path = Path.of(type.protectionDomain.codeSource.location.toURI())

    /** The generator's own jar, so a runtime with a changed generator writes the types again. */
    private fun runtimeDigest(): String {
        val digest = MessageDigest.getInstance("SHA-256")
        Files.newInputStream(jarOf(PlatformTypes::class.java)).use { input ->
            val buffer = ByteArray(1 shl 16)
            while (true) {
                val read = input.read(buffer)
                if (read < 0) break
                digest.update(buffer, 0, read)
            }
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }
}
