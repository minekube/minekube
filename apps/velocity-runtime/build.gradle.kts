plugins {
    kotlin("jvm") version "2.4.10"
}

repositories {
    mavenCentral()
    maven("https://repo.papermc.io/repository/maven-public/")
}

val velocityVersion = providers.gradleProperty("velocityVersion").get()
val velocityApi = "com.velocitypowered:velocity-api:$velocityVersion"
val graalVersion = "25.0.5"
val kotlinVersion = "2.4.10"

// Bundle hosting shared with the Paper and Fabric runtimes.
sourceSets.main {
    kotlin.srcDir("../runtime-core/src/main/kotlin")
    // The connector's JVM side, shared with the Paper runtime.
    kotlin.srcDir("../runtime-core/src/connector/kotlin")
    // The generator: the runtime writes the types of the proxy it runs on (`PlatformTypes`), the build those
    // of the pinned build into packages/velocity-types.
    kotlin.srcDir("../runtime-core/src/typegen/kotlin")
}

// The generator's class path for `generateTypes`: the pinned Velocity API.
val typegen: Configuration = configurations.create("typegen")

// Velocity loads a plugin from its one jar and has no library loading: these jars ship inside it, under
// `libraries/`, and the plugin puts them on its class path before the runtime loads (see `MinekubePlugin`).
val bundled: Configuration = configurations.create("bundled")

dependencies {
    compileOnly(velocityApi)
    // Velocity's Netty, for the connector's local channels.
    compileOnly("io.netty:netty-transport:4.2.16.Final")
    compileOnly("org.graalvm.polyglot:polyglot:$graalVersion")
    compileOnly("org.graalvm.tools:profiler-tool:$graalVersion")
    bundled("org.jetbrains.kotlin:kotlin-stdlib:$kotlinVersion")
    bundled("org.graalvm.polyglot:polyglot:$graalVersion")
    bundled("org.graalvm.js:js-language:$graalVersion")
    bundled("org.graalvm.truffle:truffle-runtime:$graalVersion")
    // The CPU sampler of `Profiler`.
    bundled("org.graalvm.tools:profiler-tool:$graalVersion")
    // The generator reads nullability from bytecode.
    compileOnly("org.ow2.asm:asm:9.11.1")
    bundled("org.ow2.asm:asm:9.11.1")
    typegen(velocityApi)
    typegen("org.ow2.asm:asm:9.11.1")
}

tasks.jar {
    archiveFileName.set("minekube-velocity-runtime.jar")
    from(rootProject.file("../../LICENSE"))
    into("libraries") { from(bundled) }
}

apply(from = "../runtime-core/connector.gradle.kts")

// Velocity 4 runs on Java 25 and is the oldest Velocity the runtime supports.
java {
    targetCompatibility = JavaVersion.VERSION_25
}

tasks.withType<JavaCompile>().configureEach { options.release.set(25) }

kotlin {
    compilerOptions.jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_25)
}

// Types come from the jars a proxy bundle can call: the Velocity API and the libraries it exposes. Generated,
// never committed: `bun run types` writes them for the monorepo's own checks.
val typesOutput = rootProject.file("../../packages/velocity-types/velocity.d.ts")
// Interfaces bundles implement with JS functions, read by the runtime (runtime-core's Callbacks).
val interfacesOutput = file("src/main/resources/minekube/interfaces.txt")
tasks.register<JavaExec>("generateTypes") {
    // The compiled generator without the resources, which take interfaces.txt from this task.
    val classpath = sourceSets.main.get().output.classesDirs + configurations.runtimeClasspath.get() + typegen
    this.classpath = classpath
    mainClass.set("com.minekube.typegen.TypeGenKt")
    val scanned = Regex("^(velocity-api|velocity-brigadier|adventure-[a-z-]+|examination-api)-.*\\.jar$")
    argumentProviders.add(CommandLineArgumentProvider {
        listOf(typesOutput.absolutePath, interfacesOutput.absolutePath) + classpath.files.filter { scanned.matches(it.name) }.map { it.absolutePath }
    })
    inputs.files(classpath)
    outputs.file(typesOutput)
    outputs.file(interfacesOutput)
}

// The connector's JVM side against the real native library, with players through a real relay.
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
    testImplementation("io.netty:netty-transport:4.2.16.Final")
    testRuntimeOnly("org.junit.platform:junit-platform-launcher")
    testRuntimeOnly(files(layout.buildDirectory.dir("test-natives")).builtBy(testNatives))
}

tasks.test {
    useJUnitPlatform()
    dependsOn(buildRelay)
    systemProperty("minekube.relay", relayBinary.absolutePath)
    jvmArgs("--enable-native-access=ALL-UNNAMED")
    testLogging { events("failed"); exceptionFormat = org.gradle.api.tasks.testing.logging.TestExceptionFormat.FULL }
}

// generateTypes writes interfaces.txt into the resources: in a build that runs both, copy them afterwards.
tasks.processResources { mustRunAfter("generateTypes") }
