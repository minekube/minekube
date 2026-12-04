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
}

java {
    targetCompatibility = JavaVersion.VERSION_25
}

kotlin {
    compilerOptions.jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_25)
}
