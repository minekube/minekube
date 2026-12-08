plugins {
    kotlin("jvm") version "2.4.10"
}

repositories {
    mavenCentral()
}

val minestomVersion = providers.gradleProperty("minestomVersion").get()
val minestom = "net.minestom:minestom:$minestomVersion"
val graalVersion = "25.0.5"
val kotlinVersion = "2.4.10"
val asmVersion = "9.11.1"
val nettyVersion = "4.2.16.Final"

// Bundle hosting, the connector's JVM side and the generator, shared with the Paper and Velocity runtimes.
sourceSets.main {
    kotlin.srcDir("../runtime-core/src/main/kotlin")
    kotlin.srcDir("../runtime-core/src/connector/kotlin")
    kotlin.srcDir("../runtime-core/src/typegen/kotlin")
}

// Minestom is a library, so the runtime is the server's main program. Minestom and its libraries come from where it
// runs (`mk` resolves the version a project names from Maven Central, the image ships the pinned one) on the class
// path; the runtime's own libraries (Kotlin, GraalJS, ASM, Netty for the connector) ship inside its jar, under
// `libraries/`, with the runtime's classes, and `Launcher` loads them all in a class loader of their own.
val bundled: Configuration = configurations.create("bundled")

// The pinned Minestom with everything it loads, for the image and the build's own checks.
val server: Configuration = configurations.create("server")

// The generator's class path for `generateTypes`: the pinned Minestom.
val typegen: Configuration = configurations.create("typegen")

dependencies {
    compileOnly(minestom)
    compileOnly("org.graalvm.polyglot:polyglot:$graalVersion")
    compileOnly("org.graalvm.tools:profiler-tool:$graalVersion")
    // The generator reads nullability from bytecode.
    compileOnly("org.ow2.asm:asm:$asmVersion")
    // The connector reaches Minestom over loopback through Netty, as it reaches Paper and Velocity.
    compileOnly("io.netty:netty-transport:$nettyVersion")
    // Without JetBrains' annotations: Minestom brings a newer version.
    bundled("org.jetbrains.kotlin:kotlin-stdlib:$kotlinVersion") { exclude(group = "org.jetbrains", module = "annotations") }
    bundled("org.graalvm.polyglot:polyglot:$graalVersion")
    bundled("org.graalvm.js:js-language:$graalVersion")
    bundled("org.graalvm.truffle:truffle-runtime:$graalVersion")
    // The CPU sampler of `Profiler`.
    bundled("org.graalvm.tools:profiler-tool:$graalVersion")
    bundled("org.ow2.asm:asm:$asmVersion")
    bundled("io.netty:netty-transport:$nettyVersion")
    // Minestom logs through SLF4J; this sends it to java.util.logging, as the runtime logs. Minestom brings the API.
    bundled("org.slf4j:slf4j-jdk14:2.0.17") { isTransitive = false }
    server(minestom)
    typegen(minestom)
    typegen("org.ow2.asm:asm:$asmVersion")
}

// The runtime's own classes, a library like the others: the launcher alone is loaded from the class path, where
// Kotlin is not.
val runtimeClasses = tasks.register<Jar>("runtimeClasses") {
    archiveFileName.set("minekube-minestom-runtime-classes.jar")
    destinationDirectory.set(layout.buildDirectory.dir("runtime-classes"))
    from(sourceSets.main.get().output) { exclude("com/minekube/minestom/Launcher.class") }
}

tasks.jar {
    archiveFileName.set("minekube-minestom-runtime.jar")
    // The launcher, the native connector library (`connector.gradle.kts`) and the libraries; nothing else of the
    // main output, which is in the runtime's classes.
    exclude { !it.isDirectory && it.relativePath.pathString.let { path -> path.startsWith("com/minekube/") && path != "com/minekube/minestom/Launcher.class" || path.startsWith("minekube/") } }
    includeEmptyDirs = false
    from(rootProject.file("../../LICENSE"))
    into("libraries") {
        from(bundled)
        from(runtimeClasses)
    }
    manifest { attributes("Main-Class" to "com.minekube.minestom.Launcher") }
}

apply(from = "../runtime-core/connector.gradle.kts")

// Minestom runs on Java 25.
java {
    targetCompatibility = JavaVersion.VERSION_25
}

tasks.withType<JavaCompile>().configureEach { options.release.set(25) }

kotlin {
    compilerOptions.jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_25)
}

// Types come from the jars a game can call: Minestom and Adventure. Generated, never committed: `bun run types`
// writes them for the monorepo's own checks.
val typesOutput = rootProject.file("../../packages/minestom-types/minestom.d.ts")
// Interfaces bundles implement with JS functions, read by the runtime (runtime-core's Callbacks).
val interfacesOutput = file("src/main/resources/minekube/interfaces.txt")
tasks.register<JavaExec>("generateTypes") {
    // The compiled generator without the resources, which take interfaces.txt from this task.
    val classpath = sourceSets.main.get().output.classesDirs + configurations.compileClasspath.get() + bundled + typegen
    this.classpath = classpath
    mainClass.set("com.minekube.typegen.TypeGenKt")
    val scanned = Regex("^(minestom|adventure-[a-z-]+)-[0-9].*\\.jar$")
    argumentProviders.add(CommandLineArgumentProvider {
        listOf(typesOutput.absolutePath, interfacesOutput.absolutePath) + classpath.files.filter { scanned.matches(it.name) }.map { it.absolutePath }
    })
    inputs.files(classpath)
    outputs.file(typesOutput)
    outputs.file(interfacesOutput)
}

// The pinned Minestom's jars in one folder, for the production image (`Dockerfile`) and the e2e tests.
tasks.register<Sync>("serverLibraries") {
    from(server)
    into(layout.buildDirectory.dir("minestom"))
}

// The connector's JVM side with Minestom's own networking, against the real native library and a real relay.
val relayBinary: File = rootProject.file("../../target/release/minekube-relay")
val buildRelay = tasks.register<Exec>("buildRelay") {
    workingDir(rootProject.file("../.."))
    commandLine("cargo", "build", "--release", "--locked", "-p", "relay")
}
val connectorPlatform = extra["connectorPlatform"] as String
val testNatives = tasks.register<Sync>("testNatives") {
    val build = tasks.named("buildConnector")
    dependsOn(build)
    from(build.map { it.outputs.files }) { into("natives/$connectorPlatform") }
    into(layout.buildDirectory.dir("test-natives"))
}

dependencies {
    testImplementation(kotlin("test"))
    testImplementation(minestom)
    testImplementation("io.netty:netty-transport:$nettyVersion")
    testImplementation("org.graalvm.polyglot:polyglot:$graalVersion")
    // JS for the bundles BundlesTest loads.
    testRuntimeOnly("org.graalvm.js:js-language:$graalVersion")
    testRuntimeOnly("org.graalvm.truffle:truffle-runtime:$graalVersion")
    // The CPU sampler of ProfilerTest.
    testRuntimeOnly("org.graalvm.tools:profiler-tool:$graalVersion")
    testRuntimeOnly("org.junit.platform:junit-platform-launcher")
    testRuntimeOnly(files(layout.buildDirectory.dir("test-natives")).builtBy(testNatives))
}

tasks.test {
    useJUnitPlatform()
    dependsOn(buildRelay)
    systemProperty("minekube.relay", relayBinary.absolutePath)
    // For the tests that start a JVM of their own (ProfilerScrubTest).
    systemProperty("minekube.testClasspath", sourceSets.test.get().runtimeClasspath.asPath)
    jvmArgs("--enable-native-access=ALL-UNNAMED")
    testLogging { events("failed"); exceptionFormat = org.gradle.api.tasks.testing.logging.TestExceptionFormat.FULL }
}

// generateTypes writes interfaces.txt into the resources: in a build that runs both, copy them afterwards.
tasks.processResources { mustRunAfter("generateTypes") }
