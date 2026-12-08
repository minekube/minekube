package com.minekube.runtime

import jdk.jfr.Configuration
import jdk.jfr.Recording
import jdk.jfr.consumer.RecordingFile
import org.graalvm.polyglot.Engine
import java.nio.file.Files
import java.nio.file.Path
import java.util.concurrent.TimeUnit
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * What a server was started with is not in a recording the runtime makes: the connector's settings reach a server through
 * its environment, its system properties and its command line, and a recording is handed to others. The server here is a
 * JVM of its own with a secret in each, which writes a recording, as the runtime does, and as JFR would with its own settings.
 */
class ProfilerScrubTest {
    private val secrets = listOf("ENV-SECRET-4f1a", "PROPERTY-SECRET-77c2", "ARGUMENT-SECRET-9d03")

    private fun record(mode: String): Pair<Path, List<String>> {
        val out = Files.createTempFile("minekube-scrub", ".jfr")
        val java = Path.of(System.getProperty("java.home"), "bin", "java").toString()
        val process = ProcessBuilder(
            java, "-cp", System.getProperty("minekube.testClasspath"), "-Dminekube.connector.token=${secrets[1]}",
            "com.minekube.runtime.ScrubProbe", mode, out.toString(), secrets[2],
        ).redirectErrorStream(true).also { it.environment()["MINEKUBE_CONNECTOR_TOKEN"] = secrets[0] }.start()
        val output = process.inputStream.bufferedReader().readText()
        assertTrue(process.waitFor(60, TimeUnit.SECONDS) && process.exitValue() == 0, output)
        return out to RecordingFile.readAllEvents(out).map { it.eventType.name }.distinct().sorted()
    }

    private fun holds(file: Path, secret: String): Boolean {
        val bytes = Files.readAllBytes(file)
        return String(bytes, Charsets.ISO_8859_1).contains(secret) ||
            // JFR keeps strings in UTF-8, and in UTF-16 for some constants.
            String(bytes, Charsets.UTF_16LE).contains(secret) || String(bytes, Charsets.UTF_16BE).contains(secret)
    }

    @Test
    fun `a recording of the runtime carries no environment variable, system property, argument or process of its server`() {
        val (file, types) = record("scrubbed")
        try {
            for (secret in secrets) assertFalse(holds(file, secret), "$secret is in the recording")
            for (type in Profiler.scrubbed) assertFalse(type in types, "$type is in the recording: $types")
            // It is a recording all the same.
            assertTrue("minekube.BundleCall" in types || "jdk.GCConfiguration" in types, "$types")
        } finally {
            Files.deleteIfExists(file)
        }
    }

    @Test
    fun `the same server recorded with JFR's own settings shows what the test looks for`() {
        val (file, types) = record("plain")
        try {
            for (secret in secrets) assertTrue(holds(file, secret), "$secret is not in a plain recording: the test cannot tell")
            assertTrue(Profiler.scrubbed.all { it in types }, "$types")
        } finally {
            Files.deleteIfExists(file)
        }
    }
}

/** The server of [ProfilerScrubTest]: records a second as the runtime does (`scrubbed`) or as JFR does by itself (`plain`). */
object ScrubProbe {
    @JvmStatic
    fun main(args: Array<String>) {
        val (mode, out) = args
        val file = Path.of(out)
        if (mode == "plain") {
            Recording(Configuration.getConfiguration("default")).use { recording ->
                recording.start()
                Thread.sleep(300)
                recording.stop()
                recording.dump(file)
            }
        } else {
            Engine.newBuilder("js").build().use { engine ->
                val profiler = Profiler(engine) { emptyMap() }
                profiler.startRecording()
                Thread.sleep(300)
                val dump = profiler.stopRecording()
                Files.copy(dump, file, java.nio.file.StandardCopyOption.REPLACE_EXISTING)
                Files.deleteIfExists(dump)
            }
        }
    }
}
