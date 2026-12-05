// Applied by the Paper and Velocity runtimes: builds the connector's native library (`packages/connector`,
// Rust) and puts it into the plugin jar under `natives/<os>-<arch>/`, where `Native.load` finds it.
// Only for the machine that builds; the other platforms come from CI (docs/connector.md, step 6).

val repository: File = file("../..")
val os = System.getProperty("os.name").lowercase().let { if ("mac" in it) "macos" else if ("win" in it) "windows" else "linux" }
val arch = System.getProperty("os.arch").lowercase().let { if (it == "amd64" || it == "x86_64") "x86_64" else if (it == "arm64" || it == "aarch64") "aarch64" else it }
val library: File = repository.resolve("target/release/" + System.mapLibraryName("minekube_connector"))

val buildConnector = tasks.register<Exec>("buildConnector") {
    workingDir(repository)
    commandLine("cargo", "build", "--release", "--locked", "-p", "connector")
    inputs.files(fileTree(repository.resolve("packages")) { include("connector/**", "connect-wire/**"); exclude("**/target/**") }, repository.resolve("Cargo.lock"))
    outputs.file(library)
}

tasks.named<org.gradle.jvm.tasks.Jar>("jar") {
    dependsOn(buildConnector)
    from(library) { into("natives/$os-$arch") }
}
