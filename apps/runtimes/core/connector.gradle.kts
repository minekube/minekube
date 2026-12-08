// Applied by the Paper and Velocity runtimes: puts the connector's native library (`packages/connect/connector`,
// Rust) into the plugin jar under `natives/<os>-<arch>/`, where `Native.load` finds it. By default it is
// built here, for this machine only. With `-PconnectorNatives=<dir>` the jar takes every platform's
// library from `<dir>/<os>-<arch>/` instead, as CI builds them (.github/workflows/natives.yml).

val repository: File = file("../../..")
val os = System.getProperty("os.name").lowercase().let { if ("mac" in it) "macos" else if ("win" in it) "windows" else "linux" }
val arch = System.getProperty("os.arch").lowercase().let { if (it == "amd64" || it == "x86_64") "x86_64" else if (it == "arm64" || it == "aarch64") "aarch64" else it }
val library: File = repository.resolve("target/release/" + System.mapLibraryName("minekube_connector"))
val prebuilt: File? = providers.gradleProperty("connectorNatives").orNull?.let { file(it) }

// The folder under `natives/` for this machine, for tests that load the library from the class path.
extra["connectorPlatform"] = "$os-$arch"

val buildConnector = tasks.register<Exec>("buildConnector") {
    onlyIf { prebuilt == null }
    workingDir(repository)
    commandLine("cargo", "build", "--release", "--locked", "-p", "connector")
    inputs.files(fileTree(repository.resolve("packages/connect")) { include("connector/**", "connect-wire/**"); exclude("**/target/**") }, repository.resolve("Cargo.lock"))
    outputs.file(library)
}

tasks.named<org.gradle.jvm.tasks.Jar>("jar") {
    if (prebuilt != null) {
        from(prebuilt) { into("natives") }
    } else {
        dependsOn(buildConnector)
        from(library) { into("natives/$os-$arch") }
    }
}
