package com.minekube.typegen

import java.net.URLClassLoader
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.StandardCopyOption
import java.security.MessageDigest

/**
 * The types of the platform a runtime runs on, generated where it runs, from the jars that platform loaded:
 * what `mk dev` copies into a project. Nothing of the platform's API ships with Minekube; every machine makes
 * its own types from its own server. Written again only when the scanned jars or the runtime change.
 */
object PlatformTypes {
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
