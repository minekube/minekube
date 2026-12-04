plugins {
    kotlin("jvm") version "2.4.10"
}

repositories {
    mavenCentral()
    maven("https://repo.papermc.io/repository/maven-public/")
}

val paperApi = "io.papermc.paper:paper-api:1.21.11-R0.1-SNAPSHOT"
val graalVersion = "25.0.5"
val kotlinVersion = "2.4.10"

val typegen: SourceSet by sourceSets.creating

dependencies {
    compileOnly(paperApi)
    compileOnly("org.graalvm.polyglot:polyglot:$graalVersion")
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
}

// Types come from the jars a game can call: the Paper API and the libraries it exposes.
val typesOutput = rootProject.file("../../packages/paper/paper.d.ts")
tasks.register<JavaExec>("generateTypes") {
    val classpath = typegen.runtimeClasspath
    this.classpath = classpath
    mainClass.set("com.minekube.games.typegen.TypeGenKt")
    val scanned = Regex("^(paper-api|adventure-[a-z-]+|examination-api|brigadier|joml)-.*\\.jar$")
    argumentProviders.add(CommandLineArgumentProvider {
        listOf(typesOutput.absolutePath) + classpath.files.filter { scanned.matches(it.name) }.map { it.absolutePath }
    })
    inputs.files(classpath)
    outputs.file(typesOutput)
}

java {
    targetCompatibility = JavaVersion.VERSION_21
}

kotlin {
    compilerOptions.freeCompilerArgs.add("-Xjdk-release=21")
    compilerOptions.jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_21)
}
