plugins {
    kotlin("jvm") version "2.4.10"
    id("net.fabricmc.fabric-loom") version "1.19.7"
}

val minecraftVersion = project.property("minecraftVersion") as String
val fabricLoaderVersion = project.property("fabricLoaderVersion") as String
val fabricApiVersion = project.property("fabricApiVersion") as String
val graalVersion = "25.0.5"
val kotlinVersion = "2.4.10"

// Bundle hosting shared with the Paper runtime.
sourceSets.main { kotlin.srcDir("../runtime-core/src/main/kotlin") }

// Shipped inside the mod jar (jar-in-jar), so the mod needs nothing else installed.
val bundled: Configuration = configurations.create("bundled")
configurations.implementation { extendsFrom(bundled) }

dependencies {
    minecraft("com.mojang:minecraft:$minecraftVersion")
    implementation("net.fabricmc:fabric-loader:$fabricLoaderVersion")
    bundled(fabricApi.module("fabric-lifecycle-events-v1", fabricApiVersion))
    bundled("org.jetbrains.kotlin:kotlin-stdlib:$kotlinVersion")
    bundled("org.graalvm.polyglot:polyglot:$graalVersion")
    bundled("org.graalvm.js:js-language:$graalVersion")
    bundled("org.graalvm.truffle:truffle-runtime:$graalVersion")
    // The CPU sampler of `Profiler`.
    bundled("org.graalvm.tools:profiler-tool:$graalVersion")
}

// Every resolved jar of `bundled`, its transitive dependencies included, nested into the mod.
afterEvaluate {
    dependencies {
        for (artifact in bundled.resolvedConfiguration.resolvedArtifacts) {
            if (artifact.extension == "jar") add("include", artifact.moduleVersion.id.toString() + (artifact.classifier?.let { ":$it" } ?: ""))
        }
    }
}

tasks.processResources {
    inputs.property("version", project.version)
    filesMatching("fabric.mod.json") { expand("version" to project.version, "minecraftVersion" to minecraftVersion) }
}

tasks.jar {
    archiveFileName.set("minekube-fabric-runtime.jar")
    from(rootProject.file("../../LICENSE"))
}

java {
    targetCompatibility = JavaVersion.VERSION_25
}

kotlin {
    compilerOptions.jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_25)
}

// Types for bundles, from the client jar and the libraries its API exposes, like packages/paper-types from Paper's.
val typegen: SourceSet = sourceSets.create("typegen")
typegen.kotlin.srcDir("../runtime-core/src/typegen/kotlin")
typegen.compileClasspath += sourceSets.main.get().compileClasspath
typegen.runtimeClasspath += sourceSets.main.get().compileClasspath
dependencies { "typegenImplementation"("org.ow2.asm:asm:9.11.1") }

val typesOutput = rootProject.file("../../packages/minecraft-types/minecraft.d.ts")
// Interfaces bundles implement with JS functions, read by the runtime (runtime-core's Callbacks).
val interfacesOutput = file("src/main/resources/minekube/interfaces.txt")
tasks.register<JavaExec>("generateTypes") {
    val classpath = typegen.runtimeClasspath
    this.classpath = classpath
    mainClass.set("com.minekube.typegen.TypeGenKt")
    val scanned = Regex("^(minecraft-merged-.*|brigadier-.*|joml-.*)\\.jar$")
    argumentProviders.add(CommandLineArgumentProvider {
        listOf(typesOutput.absolutePath, interfacesOutput.absolutePath) + classpath.files.filter { scanned.matches(it.name) }.map { it.absolutePath }
    })
    inputs.files(classpath)
    outputs.file(typesOutput)
    outputs.file(interfacesOutput)
}

// generateTypes writes interfaces.txt into the resources: in a build that runs both, copy them afterwards.
tasks.processResources { mustRunAfter("generateTypes") }

// The class `mk client --account` starts a client with (`Launch`): its arguments that its command line must not show,
// the account's token, come on standard input. Plain Java with nothing else inside: it runs before Fabric and Kotlin.
val launch: SourceSet = sourceSets.create("launch")
tasks.named<JavaCompile>(launch.compileJavaTaskName) {
    options.release.set(8)
    // Java 8 is what it targets, on purpose: no warning that the release is old.
    options.compilerArgs.add("-Xlint:-options")
}
val launchJar = tasks.register<Jar>("launchJar") {
    archiveFileName.set("minekube-client-launch.jar")
    from(launch.output)
    from(rootProject.file("../../LICENSE"))
    isPreserveFileTimestamps = false
    isReproducibleFileOrder = true
}
// Built with the rest, as by CI's `gradlew build`.
tasks.named("assemble") { dependsOn(launchJar) }
