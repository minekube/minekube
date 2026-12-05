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

// Bundle hosting shared with the Fabric client runtime.
sourceSets.main { kotlin.srcDir("../runtime-core/src/main/kotlin") }

val typegen: SourceSet = sourceSets.create("typegen")
typegen.kotlin.srcDir("../runtime-core/src/typegen/kotlin")

// The connector (FFM, so Java 22 and newer): its JVM side shared with the Velocity runtime, and the Paper
// injection. Compiled apart from the Java 21 runtime and loaded only on a JVM that has FFM.
val connector: SourceSet = sourceSets.create("connector")
connector.kotlin.srcDirs("../runtime-core/src/connector/kotlin", "src/connector/kotlin")

dependencies {
    compileOnly(oldestPaperApi)
    compileOnly("org.graalvm.polyglot:polyglot:$graalVersion")
    "connectorCompileOnly"(oldestPaperApi)
    // The oldest Netty a supported Paper ships; 4.2 runs what compiles against it.
    "connectorCompileOnly"("io.netty:netty-transport:4.1.115.Final")
    "typegenImplementation"(paperApi)
    "typegenImplementation"("org.ow2.asm:asm:9.9")
}

tasks.processResources {
    val versions = mapOf("graalVersion" to graalVersion, "kotlinVersion" to kotlinVersion)
    inputs.properties(versions)
    filesMatching("plugin.yml") { expand(versions) }
}

tasks.jar {
    archiveFileName.set("minekube-paper-runtime.jar")
    from(connector.output)
}

tasks.named<JavaCompile>(connector.compileJavaTaskName) { options.release.set(22) }
tasks.named<org.jetbrains.kotlin.gradle.tasks.KotlinCompile>("compileConnectorKotlin") {
    compilerOptions.jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_22)
    compilerOptions.freeCompilerArgs.set(listOf("-Xjdk-release=22"))
}

apply(from = "../runtime-core/connector.gradle.kts")

// Types come from the jars a game can call: the Paper API and the libraries it exposes.
val typesOutput = rootProject.file("../../packages/paper/paper.d.ts")
// Interfaces bundles implement with JS functions, read by the runtime (runtime-core's Callbacks).
val interfacesOutput = file("src/main/resources/minekube/interfaces.txt")
tasks.register<JavaExec>("generateTypes") {
    val classpath = typegen.runtimeClasspath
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

// One runtime jar for every supported Paper version: Java 21 bytecode runs on 1.21 (Java 21) and 26 (Java 25).
java {
    targetCompatibility = JavaVersion.VERSION_21
}

kotlin {
    compilerOptions.freeCompilerArgs.add("-Xjdk-release=21")
    compilerOptions.jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_21)
}

// The generator is a build tool on the build's JDK, so it can read the newest Paper jars.
for (name in listOf(typegen.compileClasspathConfigurationName, typegen.runtimeClasspathConfigurationName)) {
    configurations.named(name) { attributes { attribute(TargetJvmVersion.TARGET_JVM_VERSION_ATTRIBUTE, 25) } }
}
tasks.named<JavaCompile>(typegen.compileJavaTaskName) { options.release.set(25) }
tasks.named<org.jetbrains.kotlin.gradle.tasks.KotlinCompile>("compileTypegenKotlin") {
    compilerOptions.jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_25)
    compilerOptions.freeCompilerArgs.set(listOf("-Xjdk-release=25"))
}

// generateTypes writes interfaces.txt into the resources: in a build that runs both, copy them afterwards.
tasks.processResources { mustRunAfter("generateTypes") }
