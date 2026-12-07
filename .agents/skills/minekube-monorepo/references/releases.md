# The distribution and releases

How the CLI behaves from a checkout and from a release (state, Java, jars, SDK packages, relay, local API) is the table in [the CLI's README](../../../../tools/minekube-cli/README.md), "Checkout and release". `installation.ts` decides which one runs; everything a command needs from the checkout goes through it (`tools/minekube-cli/AGENTS.md`).

## What `bun run dist` builds

`mise exec -- bun run dist` (`tools/minekube-cli/release.ts`) builds `dist/<build>/`, where `<build>` is `git describe --always --dirty --abbrev=12`: the folder a host serves under `MINEKUBE_DIST`.

| File | Is |
|---|---|
| `manifest.json` | `build`, `version`, `dist`, `versions` (GraalVM, the Paper, Velocity and Minestom builds, Minecraft and Fabric Loader), `graalvm` (Oracle's URL, SHA-256 and size per platform), `workerd` (npm's URL, SHA-512 and size per platform), `files` (SHA-256 and size of everything below but the CLI) |
| `minekube-cli.tgz` | what `bun add -g` installs: `cli.js` (the CLI bundled; only Effect's packages stay npm dependencies), `template/` with the checkout's `.oxlintrc.json`, the same `manifest.json` |
| `minekube-runtime.tgz`, `minekube-paper.tgz`, `minekube-minestom.tgz`, `minekube-velocity.tgz`, `minekube-network.tgz`, `minekube-vite.tgz` | the SDK packages (`sdkPackages` in `installation.ts`) a project's `package.json` names by URL |
| `minekube-paper-runtime.jar`, `minekube-velocity-runtime.jar`, `minekube-minestom-runtime.jar`, `minekube-fabric-runtime.jar`, `minekube-client-launch.jar`, `minekube-typegen.jar` | the runtimes (`runtimes` in `installation.ts`), the server ones with the connector of this machine, or of every platform with `--natives`; the class a client playing as an account starts with; and the generator `mk types` runs |
| `minekube-api.json` | the local Minekube API: the Worker as `alchemy dev` bundles it, for workerd (`api-bundle.ts`) |
| `minekube-relay-<os>-<arch>` (`.exe` on Windows) | the relay of `mk dev`, `mk relay` and the dev network: this machine's, or every platform's with `--relays` |
| `SHA256SUMS` | every file's SHA-256, for `sha256sum -c` |

## Releases

Every build of `main` that passes CI and changes what ships is a GitHub Release (`release` in `ci.yml`; a change to docs, the website, the hub or infra alone releases nothing, see `.github/changes.sh`), tagged `<build>`, with these files as its assets and `--dist https://github.com/minekube/minekube/releases/download`, so `<dist>/<build>/<file>` is the asset's URL. The newest is `latest`: `bun add -g https://github.com/minekube/minekube/releases/latest/download/minekube-cli.tgz`. Every file has a signed build provenance (`gh attestation verify <file> --repo minekube/minekube`). The jobs that build the release pin their actions by commit SHA, and the Linux natives' `cargo-zigbuild` and `ziglang` by version; Linux builds link against glibc 2.17.

CI also publishes a server image per platform version from the distribution's jars, built again only when what goes into it changed (the annotation `com.minekube.inputs` of the image `<version>` names): `ghcr.io/minekube/minekube-paper:<version>` for every entry of `apps/paper-runtime/versions.json`, `ghcr.io/minekube/minekube-minestom:<release>` for `apps/minestom-runtime/versions.json`, and the relay image (`relay-image.yml`). Their folders' `AGENTS.md` say more.

## The released CLI

- It keeps everything in `~/.minekube` (`MINEKUBE_HOME`): the dev directories as in a checkout's `.dev`, the client cache `minecraft`, the local API's state `api`, and `cache` with `graalvm-jdk-<version>`, `workerd-<version>` and `<build>/` (the runtime jars, the API bundle, the relay).
- It downloads from `MINEKUBE_DIST/<build>/` (or the manifest's `dist`) and verifies each file against the manifest before it gets its name, and again each time a cached file is used; a cached file needs no `MINEKUBE_DIST`. Archives unpack into a scratch directory beside their place and move there whole, so two `mk` at once on a cold cache both work.
- workerd needs glibc 2.35 and the relay 2.17: on older Linux or musl the CLI says so. Oracle builds GraalVM 25 for neither macOS on x86-64 nor Linux on musl: there `--java` names a Java 25.
- Not yet: the SDK is not on npm, so a project keeps the tarballs it was created with, and there is no update command. Switching to npm changes only the template's dependency specifiers.
