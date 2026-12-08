package com.minekube.runtime

import jdk.jfr.consumer.RecordingFile
import org.graalvm.polyglot.Engine
import java.nio.file.Files
import java.nio.file.Path
import java.util.concurrent.TimeUnit
import java.util.logging.Logger
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

/**
 * The profiler: one named JFR recording that runs as a ring and is written without stopping, and the sampler of the
 * bundles' JS as a `.cpuprofile`.
 */
class ProfilerTest {
    private val engine = Engine.newBuilder("js").build()
    private val profiler = Profiler(engine) { mapOf("game" to "abc12345") }
    private val files = mutableListOf<Path>()

    @AfterTest
    fun cleanUp() {
        profiler.close()
        engine.close()
        files.forEach(Files::deleteIfExists)
    }

    @Test
    fun `a recording runs once, is written while it runs and again when it stops`() {
        val state = profiler.startRecording()
        assertEquals("default", state.configuration)
        assertEquals(state, profiler.recordingState())
        assertTrue(assertFailsWith<IllegalStateException> { profiler.startRecording() }.message!!.contains("A recording runs since"))

        val host = CallingHost()
        host.call("slow") { spin(3) }
        host.call("quick") {}
        BundleCalls.report()

        val snapshot = profiler.snapshot().also(files::add)
        // The ring goes on after a snapshot, with what it held.
        assertTrue(profiler.recordingState() != null)
        host.call("slow") { spin(2) }
        val stopped = profiler.stopRecording().also(files::add)
        assertEquals(null, profiler.recordingState())

        val first = RecordingFile.readAllEvents(snapshot).filter { it.eventType.name == "minekube.BundleCall" }
        val last = RecordingFile.readAllEvents(stopped).filter { it.eventType.name == "minekube.BundleCall" }
        assertEquals(listOf("slow"), first.map { it.getString("call") })
        assertEquals(listOf("slow", "slow"), last.map { it.getString("call") })
        val stats = RecordingFile.readAllEvents(snapshot).filter { it.eventType.name == "minekube.BundleCallStats" }
        assertEquals(setOf("slow", "quick"), stats.map { it.getString("call") }.toSet())
        assertTrue(assertFailsWith<IllegalStateException> { profiler.snapshot() }.message!!.contains("No recording runs"))
        assertTrue(assertFailsWith<IllegalStateException> { profiler.stopRecording() }.message!!.contains("No recording runs"))
    }

    @Test
    fun `a recording of a ring keeps its limits and a configuration that does not exist is refused`() {
        assertTrue(assertFailsWith<IllegalArgumentException> { profiler.startRecording(Profiler.Settings(configuration = "nope")) }.message!!.contains("No JFR configuration nope"))
        assertEquals(null, profiler.recordingState())
        val state = profiler.startRecording(Profiler.Settings(configuration = "profile", maxAge = java.time.Duration.ofSeconds(30), maxSize = 8L * 1024 * 1024))
        assertEquals(30, state.maxAge.seconds)
        assertEquals(8L * 1024 * 1024, state.maxSize)
    }

    @Test
    fun `the sampler profiles the JS that runs while it collects, as a cpuprofile of the bundle's file`() {
        val directory = Files.createTempDirectory("minekube-profile")
        val platform = ProfilingPlatform()
        val bundles = Bundles(platform, directory)
        try {
            val sampler = bundles.profiler.startSampler(1)
            assertEquals(1, sampler.periodMillis)
            assertTrue(assertFailsWith<IllegalStateException> { bundles.profiler.startSampler() }.message!!.contains("The sampler runs since"))
            Files.writeString(
                directory.resolve("game.js"),
                """
                function hotLoop(n) { let sum = 0; for (let i = 0; i < n; i++) sum += Math.sqrt(i) % 7; return sum; }
                globalThis.minekubeBundle = { start() { hotLoop(3e7); }, stop() {} };
                """.trimIndent(),
            )
            platform.onThread { bundles.sync() }
            val until = System.nanoTime() + TimeUnit.SECONDS.toNanos(60)
            while (platform.onThread { bundles.pending().isNotEmpty() }) {
                check(System.nanoTime() < until) { "never loaded" }
                Thread.sleep(20)
            }
            val profile = bundles.profiler.stopSampler()
            assertTrue(profile.contains("\"functionName\":\"hotLoop\""), profile.take(2000))
            // The frames name the bundle's file, 0-based as Chrome has them; the revision of the bundle is beside them.
            assertTrue(Regex("\"functionName\":\"hotLoop\",\"scriptId\":\"\\d+\",\"url\":\"game.js\",\"lineNumber\":0,").containsMatchIn(profile), profile.take(2000))
            val revision = platform.notified.first { it.startsWith("Installed game") }.substringAfter("(").substringBefore(")")
            assertTrue(profile.contains("\"bundles\":{\"game\":\"$revision\"}"), "$revision ${profile.takeLast(200)}")
            // Each script says the bundle and the revision it is of.
            assertTrue(Regex("\"scripts\":\\{\"\\d+\":\\{\"bundle\":\"game\",\"revision\":\"$revision\"}}").containsMatchIn(profile), profile.takeLast(300))
            // A sample of the tree, with the time before it.
            val samples = Regex("\"samples\":\\[([^\\]]*)\\]").find(profile)!!.groupValues[1].split(",").filter { it.isNotEmpty() }
            val deltas = Regex("\"timeDeltas\":\\[([^\\]]*)\\]").find(profile)!!.groupValues[1].split(",").filter { it.isNotEmpty() }
            assertTrue(samples.size > 10, "${samples.size} samples")
            assertEquals(samples.size, deltas.size)
            assertTrue(deltas.all { it.toLong() >= 0 }, "$deltas")
            assertEquals(null, bundles.profiler.samplerState())
            assertTrue(assertFailsWith<IllegalStateException> { bundles.profiler.stopSampler() }.message!!.contains("does not run"))
        } finally {
            platform.onThread { bundles.close() }
            platform.close()
            directory.toFile().deleteRecursively()
        }
    }

    @Test
    fun `after a swap the sampler's frames are of two scripts, one for each revision that ran`() {
        val directory = Files.createTempDirectory("minekube-profile")
        val platform = ProfilingPlatform()
        val bundles = Bundles(platform, directory)
        val game = """
            function hotLoop(n) { let sum = 0; for (let i = 0; i < n; i++) sum += Math.sqrt(i) % 7; return sum; }
            globalThis.minekubeBundle = { start() { hotLoop(2e7); }, stop() {} };
        """.trimIndent()
        fun installed(count: Int) {
            val until = System.nanoTime() + TimeUnit.SECONDS.toNanos(60)
            while (platform.notified.count { it.startsWith("Installed game") || it.startsWith("Reloaded game") } < count) {
                check(System.nanoTime() < until) { "never loaded" }
                platform.onThread { bundles.sync() }
                Thread.sleep(20)
            }
        }
        try {
            bundles.profiler.startSampler(1)
            Files.writeString(directory.resolve("game.js"), game)
            installed(1)
            Files.writeString(directory.resolve("game.js"), "$game\n// second revision\n")
            installed(2)
            val profile = bundles.profiler.stopSampler()
            val revisions = Regex("\"revision\":\"([0-9a-f]{8})\"").findAll(profile.substringAfter("\"scripts\"")).map { it.groupValues[1] }.toList()
            assertEquals(2, revisions.toSet().size, profile.takeLast(400))
            // The revision the bundles list names is the second one; the first one's frames keep their own script.
            val scriptsOfHotLoop = Regex("\"functionName\":\"hotLoop\",\"scriptId\":\"(\\d+)\"").findAll(profile).map { it.groupValues[1] }.toSet()
            assertEquals(2, scriptsOfHotLoop.size, profile.take(3000))
        } finally {
            platform.onThread { bundles.close() }
            platform.close()
            directory.toFile().deleteRecursively()
        }
    }

    /** Keeps the calling thread on the CPU for [millis]. */
    private fun spin(millis: Long) {
        val until = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(millis)
        while (System.nanoTime() < until) Thread.onSpinWait()
    }

    /** A host whose bundle thread is the caller's. */
    private class CallingHost : Host("game", OnItsThread, Logger.getLogger("ProfilerTest")) {
        override val gameTime: Long? get() = null

        fun call(label: String, call: () -> Unit) = queue(label, call)
    }
}
