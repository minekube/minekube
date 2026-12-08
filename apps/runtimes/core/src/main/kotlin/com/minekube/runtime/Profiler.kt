package com.minekube.runtime

import jdk.jfr.Configuration
import jdk.jfr.FlightRecorder
import jdk.jfr.Recording
import jdk.jfr.consumer.RecordingFile
import org.graalvm.polyglot.Engine
import java.nio.file.Files
import java.nio.file.Path
import java.time.Duration
import java.time.Instant

/**
 * What a profile of this runtime is made of, started and read by [Control] (the loopback endpoint of a development
 * server) or at boot ([fromEnvironment]): a JFR recording of the JVM, and the Truffle CPU sampler of the bundles' JS.
 * Mechanism only: nothing here knows a bundle's game.
 *
 * The recording is one named JFR recording in process ([Recording]): events with the `default` or `profile` settings of
 * the JDK, the Truffle compilations among them, and this runtime's [BundleCallEvent] and [BundleCallStatsEvent]. It
 * keeps a ring of the last [Settings.maxAge] (and at most [Settings.maxSize] bytes) in the JVM's JFR repository, in the
 * temporary directory, so it can run for as long as the server does, and [snapshot] writes what it holds without
 * stopping it, as often as asked. (A recording in memory only would hand each dump the events since the last one, and
 * keep nothing.) Events that carry the process's
 * environment, system properties, command line, process list or agent options are switched off ([scrubbed]), and are
 * also left out of every file written ([dump]): JFR's chunks are shared by all recordings of the JVM, so another one
 * (`jcmd JFR.start`, an attached JMC, `-XX:StartFlightRecording` in `JAVA_TOOL_OPTIONS`) puts them into this one's
 * dump. The connector's settings reach a server through them, and a recording is something a developer hands to others.
 *
 * Every method may be called from any thread: they take this object's lock. The sampler is a Truffle instrument
 * ([JsSampler]) that the engine creates when it is first asked for, so a runtime that never profiles never loads it.
 */
class Profiler internal constructor(private val engine: Engine, private val revisions: () -> Map<String, String>) {
    /** How a recording is made. */
    data class Settings(
        /** A JFR configuration of the JDK: `default` (cheap enough to leave on) or `profile` (more samples). */
        val configuration: String = "default",
        /** How much of the past the ring keeps. */
        val maxAge: Duration = Duration.ofMinutes(10),
        /** The most it holds, in bytes. */
        val maxSize: Long = 64L * 1024 * 1024,
    )

    /** A recording that runs; [boot] when the runtime started it with the server, as a ring that nobody asked to stop. */
    data class RecordingState(val configuration: String, val since: Instant, val maxAge: Duration, val maxSize: Long, val boot: Boolean)

    /** The sampler while it collects. */
    data class SamplerState(val since: Instant, val periodMillis: Long)

    private var recording: Recording? = null
    private var recordingState: RecordingState? = null
    private var sampler: JsSampler? = null
    private var samplerState: SamplerState? = null

    @Synchronized
    fun recordingState(): RecordingState? = recordingState

    @Synchronized
    fun samplerState(): SamplerState? = samplerState

    /** The revision each bundle runs now, by id. */
    fun bundles(): Map<String, String> = revisions()

    /** Starts the recording. Fails when one runs. */
    @Synchronized
    fun startRecording(settings: Settings = Settings(), boot: Boolean = false): RecordingState {
        check(recording == null) { "A recording runs since ${recordingState?.since}: stop it first" }
        require(settings.maxAge > Duration.ZERO && settings.maxSize > 0) { "The recording's age and size must be positive" }
        val configuration = try {
            Configuration.getConfiguration(settings.configuration)
        } catch (failure: Exception) {
            // It is not one of the JDK's (a missing file), or it does not parse.
            throw IllegalArgumentException("No JFR configuration ${settings.configuration}: use default or profile", failure)
        }
        FlightRecorder.register(BundleCallEvent::class.java)
        FlightRecorder.register(BundleCallStatsEvent::class.java)
        if (!statsHooked) {
            FlightRecorder.addPeriodicEvent(BundleCallStatsEvent::class.java, BundleCalls::report)
            statsHooked = true
        }
        val next = Recording(configuration)
        next.name = RECORDING_NAME
        // A ring on disk, bounded by age and size: a server that runs for weeks keeps its last minutes, and a snapshot leaves them.
        next.setToDisk(true)
        next.maxAge = settings.maxAge
        next.maxSize = settings.maxSize
        scrubbed.forEach(next::disable)
        next.enable("minekube.BundleCall")
        next.enable("minekube.BundleCallStats").withPeriod(Duration.ofSeconds(1))
        next.start()
        recording = next
        return RecordingState(settings.configuration, Instant.now(), settings.maxAge, settings.maxSize, boot).also { recordingState = it }
    }

    /** Writes what the recording holds now to a new file, which the caller deletes; the recording goes on. */
    @Synchronized
    fun snapshot(): Path {
        val running = checkNotNull(recording) { "No recording runs: start one, or start the server with MINEKUBE_PROFILE=ring" }
        return dump(running)
    }

    /** Writes what the recording holds to a new file, which the caller deletes, and stops it. */
    @Synchronized
    fun stopRecording(): Path {
        val running = checkNotNull(recording) { "No recording runs" }
        try {
            return dump(running)
        } finally {
            running.stop()
            running.close()
            recording = null
            recordingState = null
        }
    }

    /**
     * Writes what [recording] holds to a new file, without the [scrubbed] events whoever asked for them: the recording
     * is dumped to a file of its own first, and the events that stay are written again to the file returned. Neither
     * file outlives a failure.
     */
    private fun dump(recording: Recording): Path {
        val raw = Files.createTempFile("minekube-raw-", ".jfr")
        val file = Files.createTempFile("minekube-", ".jfr")
        try {
            recording.dump(raw)
            RecordingFile(raw).use { it.write(file) { event -> event.eventType.name !in scrubbed } }
            return file
        } catch (failure: Throwable) {
            Files.deleteIfExists(file)
            throw failure
        } finally {
            Files.deleteIfExists(raw)
        }
    }

    /** Starts the sampler, which takes a sample of the JS stacks every [periodMillis]. Fails when it runs. */
    @Synchronized
    fun startSampler(periodMillis: Long = 10): SamplerState {
        check(samplerState == null) { "The sampler runs since ${samplerState?.since}: stop it first" }
        require(periodMillis in 1..1000) { "The sampler's period is 1 to 1000 ms" }
        val js = sampler ?: JsSampler(engine).also { sampler = it }
        js.start(periodMillis)
        return SamplerState(Instant.now(), periodMillis).also { samplerState = it }
    }

    /** The samples so far as a `.cpuprofile`, which Chrome DevTools, speedscope and VS Code open; the sampler goes on. */
    @Synchronized
    fun samplerSnapshot(): String {
        val js = checkNotNull(sampler.takeIf { samplerState != null }) { "The sampler does not run" }
        return js.cpuProfile(bundles())
    }

    /** The samples as a `.cpuprofile`, and stops the sampler, which drops them. */
    @Synchronized
    fun stopSampler(): String {
        val js = checkNotNull(sampler.takeIf { samplerState != null }) { "The sampler does not run" }
        try {
            return js.cpuProfile(bundles())
        } finally {
            js.stop()
            samplerState = null
        }
    }

    /** Stops what runs and drops what it holds, as the runtime closes. */
    @Synchronized
    fun close() {
        recording?.let {
            it.stop()
            it.close()
        }
        recording = null
        recordingState = null
        if (samplerState != null) sampler?.stop()
        samplerState = null
    }

    companion object {
        const val RECORDING_NAME = "minekube"

        /**
         * The JFR events that carry what a server was started with: environment variables (where a connector's token
         * and settings may be), system properties and the command line (`jdk.JVMInformation` has its arguments), and
         * the other processes of the machine, with the command lines of the ones this JVM starts (`jdk.ProcessStart`)
         * and the option strings of agents (`jdk.JavaAgent`, `jdk.NativeAgent`). Off in every recording the runtime
         * makes, and left out of every file it writes.
         */
        val scrubbed: Set<String> = linkedSetOf(
            "jdk.InitialEnvironmentVariable",
            "jdk.InitialSystemProperty",
            "jdk.JVMInformation",
            "jdk.SystemProcess",
            "jdk.ProcessStart",
            "jdk.JavaAgent",
            "jdk.NativeAgent",
        )

        // The period hook of BundleCallStatsEvent goes in once per JVM.
        private var statsHooked = false

        /**
         * The profiler of a runtime that [engine] runs bundles in, with the ring recording started when the environment
         * asks: `MINEKUBE_PROFILE=ring`, which a development server gets from `profile.ring` in vite.config.ts.
         */
        internal fun fromEnvironment(engine: Engine, revisions: () -> Map<String, String>, log: (String) -> Unit): Profiler {
            val profiler = Profiler(engine, revisions)
            val asked = System.getenv("MINEKUBE_PROFILE")
            when {
                asked == null || asked.isEmpty() -> {}
                asked == "ring" -> try {
                    val state = profiler.startRecording(boot = true)
                    log("Recording the last ${state.maxAge.toMinutes()} minutes (MINEKUBE_PROFILE=ring), up to ${state.maxSize / 1024 / 1024} MB")
                } catch (failure: Exception) {
                    // A profile is no reason for a server not to start: JFR may be off in this JVM, or its repository unwritable.
                    log("MINEKUBE_PROFILE=ring: no recording started: ${failure.message}")
                }
                else -> log("MINEKUBE_PROFILE=$asked is not known: use ring, or leave it out")
            }
            return profiler
        }
    }
}
