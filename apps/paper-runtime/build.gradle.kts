plugins {
    kotlin("jvm") version "2.4.10"
}

repositories {
    mavenCentral()
    maven("https://repo.papermc.io/repository/maven-public/")
}

val paperVersion = providers.gradleProperty("paperVersion").get()
val paperBuild = providers.gradleProperty("paperBuild").get()
// Types are generated from the pinned Paper build; the runtime compiles against the oldest Paper it supports,
// so using API newer servers alone have fails the build.
val paperApi = "io.papermc.paper:paper-api:$paperVersion.build.$paperBuild-stable"
val oldestPaperApi = "io.papermc.paper:paper-api:1.21.11-R0.1-SNAPSHOT"
val graalVersion = "25.0.5"
val kotlinVersion = "2.4.10"
val asmVersion = "9.11.1"

// Bundle hosting shared with the Fabric client runtime, and the generator: the runtime writes the types of
// the server it runs on (`PlatformTypes`), the build those of the pinned build into packages/paper-types.
sourceSets.main {
    kotlin.srcDir("../runtime-core/src/main/kotlin")
    kotlin.srcDir("../runtime-core/src/typegen/kotlin")
}

// The generator's class path for `generateTypes`: the pinned Paper API, on the build's JDK.
val typegen: Configuration = configurations.create("typegen") {
    attributes { attribute(TargetJvmVersion.TARGET_JVM_VERSION_ATTRIBUTE, 25) }
}

// The connector (FFM, so Java 22 and newer): its JVM side shared with the Velocity runtime, and the Paper
// injection. Compiled apart from the Java 21 runtime and loaded only on a JVM that has FFM.
val connector: SourceSet = sourceSets.create("connector")
connector.kotlin.srcDirs("../runtime-core/src/connector/kotlin", "src/connector/kotlin")
// The connector tells the runtime it signs instance tokens (runtime-core's `Instance`): it loads with the runtime's classes.
connector.compileClasspath += sourceSets.main.get().output

dependencies {
    compileOnly(oldestPaperApi)
    compileOnly("org.graalvm.polyglot:polyglot:$graalVersion")
    // The CPU sampler of `Profiler`; the server loads it as a library (plugin.yml).
    compileOnly("org.graalvm.tools:profiler-tool:$graalVersion")
    // The generator reads nullability from bytecode; Paper loads it from plugin.yml's libraries.
    compileOnly("org.ow2.asm:asm:$asmVersion")
    "connectorCompileOnly"(oldestPaperApi)
    // The oldest Netty a supported Paper ships; 4.2 runs what compiles against it.
    "connectorCompileOnly"("io.netty:netty-transport:4.1.115.Final")
    typegen(paperApi)
    typegen("org.ow2.asm:asm:$asmVersion")
}

tasks.processResources {
    val versions = mapOf("graalVersion" to graalVersion, "kotlinVersion" to kotlinVersion, "asmVersion" to asmVersion)
    inputs.properties(versions)
    filesMatching("plugin.yml") { expand(versions) }
}

tasks.jar {
    archiveFileName.set("minekube-paper-runtime.jar")
    from(rootProject.file("../../LICENSE"))
    from(connector.output)
}

tasks.named<JavaCompile>(connector.compileJavaTaskName) { options.release.set(22) }
tasks.named<org.jetbrains.kotlin.gradle.tasks.KotlinCompile>("compileConnectorKotlin") {
    compilerOptions.jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_22)
    compilerOptions.freeCompilerArgs.set(listOf("-Xjdk-release=22"))
}

apply(from = "../runtime-core/connector.gradle.kts")

// Types come from the jars a game can call: the Paper API and the libraries it exposes. Generated, never
// committed: `bun run types` writes them for the monorepo's own checks.
val typesOutput = rootProject.file("../../packages/paper-types/paper.d.ts")
// Interfaces bundles implement with JS functions, read by the runtime (runtime-core's Callbacks).
val interfacesOutput = file("src/main/resources/minekube/interfaces.txt")
tasks.register<JavaExec>("generateTypes") {
    // The compiled generator without the resources, which take interfaces.txt from this task.
    val classpath = sourceSets.main.get().output.classesDirs + configurations.runtimeClasspath.get() + typegen
    this.classpath = classpath
    mainClass.set("com.minekube.typegen.TypeGenKt")
    val scanned = Regex("^(paper-api|adventure-[a-z-]+|examination-api|brigadier|joml)-.*\\.jar$")
    argumentProviders.add(CommandLineArgumentProvider {
        listOf(typesOutput.absolutePath, interfacesOutput.absolutePath) + classpath.files.filter { scanned.matches(it.name) }.map { it.absolutePath }
    })
    inputs.files(classpath)
    outputs.file(typesOutput)
    outputs.file(interfacesOutput)
}

// The generator alone, for `mk` to generate a platform's types without its server (`PlatformTypes.main`, docs/projects.md,
// "Plattform-Versionen"): its classes with the Kotlin standard library and ASM inside, run on any Java 21 or newer.
val typegenRuntime: Configuration = configurations.create("typegenRuntime")
dependencies {
    typegenRuntime("org.jetbrains.kotlin:kotlin-stdlib:$kotlinVersion")
    typegenRuntime("org.ow2.asm:asm:$asmVersion")
}
tasks.register<Jar>("typegenJar") {
    archiveFileName.set("minekube-typegen.jar")
    from(sourceSets.main.get().output.classesDirs) { include("com/minekube/typegen/**") }
    from({ typegenRuntime.map { zipTree(it) } }) {
        exclude("module-info.class", "META-INF/versions/**", "META-INF/*.SF", "META-INF/*.RSA", "META-INF/*.DSA", "META-INF/MANIFEST.MF")
    }
    from(rootProject.file("../../LICENSE"))
    manifest { attributes("Main-Class" to "com.minekube.typegen.PlatformTypes") }
    duplicatesStrategy = DuplicatesStrategy.EXCLUDE
    // The same bytes from the same sources, so its digest (the types' cache key) changes only with the generator.
    isPreserveFileTimestamps = false
    isReproducibleFileOrder = true
}

// One runtime jar for every supported Paper version: Java 21 bytecode runs on 1.21 (Java 21) and 26 (Java 25).
java {
    targetCompatibility = JavaVersion.VERSION_21
}

kotlin {
    compilerOptions.freeCompilerArgs.add("-Xjdk-release=21")
    compilerOptions.jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_21)
}

// generateTypes writes interfaces.txt into the resources: in a build that runs both, copy them afterwards.
tasks.processResources { mustRunAfter("generateTypes") }
