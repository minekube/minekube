plugins {
    kotlin("jvm") version "2.4.10"
}

repositories {
    mavenCentral()
    maven("https://repo.papermc.io/repository/maven-public/")
}

val graalVersion = "25.0.4"

dependencies {
    compileOnly("io.papermc.paper:paper-api:1.21.11-R0.1-SNAPSHOT")
    compileOnly("org.graalvm.polyglot:polyglot:$graalVersion")
}

tasks.processResources {
    inputs.property("graalVersion", graalVersion)
    filesMatching("plugin.yml") { expand("graalVersion" to graalVersion) }
}

val contractFile = layout.buildDirectory.file("openapi.json")
val eventProjections = providers.environmentVariable("MINEKUBE_GAMES_EVENTS_FILE")
val capabilitySelection = providers.environmentVariable("MINEKUBE_GAMES_CAPABILITIES_FILE")
val openApi = tasks.register<JavaExec>("openApi") {
    dependsOn(tasks.classes)
    classpath = sourceSets.main.get().output + configurations.compileClasspath.get()
    mainClass.set("com.minekube.games.demo.GameContract")
    args(contractFile.get().asFile.absolutePath)
    inputs.files(classpath)
    inputs.file(eventProjections.map { file(it) }).optional()
    inputs.file(capabilitySelection.map { file(it) }).optional()
    outputs.file(contractFile)
}

tasks.jar {
    dependsOn(openApi)
    from(contractFile) { into("META-INF/minekube") }
    // Ship the stdlib with the demo so Paper can load the adapter offline.
    duplicatesStrategy = DuplicatesStrategy.EXCLUDE
    from({
        configurations.runtimeClasspath.get().map { zipTree(it) }
    })
}

java {
    targetCompatibility = JavaVersion.VERSION_21
}

kotlin {
    compilerOptions.freeCompilerArgs.add("-Xjdk-release=21")
    compilerOptions.jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_21)
    compilerOptions.javaParameters.set(true)
}
