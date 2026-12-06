import { defaults, devAddresses } from "@minekube/vite/DevSlot";
import { Console, Effect, FileSystem, Option, Path, Schema } from "effect";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { checkout, home, slotDefault } from "./installation.ts";
import { relayTokenFile } from "./operator.ts";
import { registryFlag } from "./registry.ts";

class RelayBuildFailed extends Schema.TaggedError<RelayBuildFailed, { readonly brand: unique symbol }>()("RelayBuildFailed", { exitCode: Schema.Int }) {
  override get message() {
    return `Building the relay failed (cargo exited with ${this.exitCode}).`;
  }
}

/** Where the iroh relay server inside the local relay listens, and the URL connectors use for it, in this dev slot. */
export const irohRelayOf = Effect.map(devAddresses, ({ irohRelay }) => {
  const listen = `127.0.0.1:${irohRelay}`;
  return { listen, url: `http://${listen}` } as const;
});

export interface RelayOptions {
  /** Where Java players connect. */
  readonly listen: string;
  readonly registry: string;
  /** Development: hosts that name no network (`localhost`, IPs) go to this network's entry. */
  readonly defaultNetwork: Option.Option<string>;
}

/** Builds `minekube-relay` (`apps/relay`) in release mode and returns the binary. */
export const buildRelay = Effect.gen(function* () {
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const root = yield* checkout("The relay");
  yield* Console.log("Building minekube-relay");
  const exitCode = yield* spawner.exitCode(ChildProcess.make("cargo", ["build", "--release", "--quiet", "-p", "relay"], {
    cwd: root, stdin: "ignore", stdout: "inherit", stderr: "inherit",
  }));
  if (exitCode !== 0) return yield* RelayBuildFailed.make({ exitCode });
  return path.join(root, "target/release/minekube-relay");
});

/**
 * The relay's arguments and environment. It keeps its key in its working directory `directory`, and finds a relay
 * token for the registry there, which `mk` renews while the scope is open.
 */
export const relayCommandLine = Effect.fn("relayCommandLine")(function* (options: RelayOptions, directory: string) {
  const path = yield* Path.Path;
  yield* relayTokenFile(path.join(directory, "registry.token"), options.registry);
  const irohRelay = yield* irohRelayOf;
  const args = [
    "--listen", options.listen,
    "--relay-listen", irohRelay.listen,
    "--relay-url", irohRelay.url,
    "--key", "relay.key",
    "--registry", options.registry,
    "--registry-token-file", "registry.token",
    ...Option.match(options.defaultNetwork, { onNone: () => [], onSome: (network) => ["--default-network", network] }),
  ];
  return { args, env: {} };
});

export const relayCommand = Command.make("relay", {
  listen: Flag.String("listen").pipe(
    Flag.withDefault(slotDefault(({ relay }) => `127.0.0.1:${relay}`)),
    Flag.withDescription(`Where Java players connect. Defaults to 127.0.0.1:${defaults.relay}, moved by MINEKUBE_DEV_SLOT.`),
  ),
  registry: registryFlag.pipe(Flag.withDescription("The registry's URL; or MINEKUBE_REGISTRY. Start the local one with `mk registry`.")),
  defaultNetwork: Flag.String("default-network").pipe(
    Flag.optional,
    Flag.withDescription("Development: players who type a host that names no network (localhost, an IP) join this network."),
  ),
}, ({ listen, registry, defaultNetwork }) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const base = yield* home;
    const directory = path.join(base, "relay");
    const binary = yield* buildRelay;
    yield* (yield* FileSystem.FileSystem).makeDirectory(directory, { recursive: true });
    const { args, env } = yield* relayCommandLine({ listen, registry, defaultNetwork }, directory);
    yield* spawner.exitCode(ChildProcess.make(binary, args, { cwd: directory, env, extendEnv: true, stdin: "inherit", stdout: "inherit", stderr: "inherit" }));
  }).pipe(Effect.scoped)
).pipe(Command.withDescription(
  "Run a Minekube relay locally: Java players connect to it, and it passes them to the instances the registry names over iroh. Against the local registry, whose relay tokens mk makes.",
));
