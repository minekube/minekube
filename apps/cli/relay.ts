import { localJoin } from "./addresses.ts";
import { defaults, devAddresses, devDirectoriesIn } from "@minekube/alchemy/DevSlot";
import { Console, Effect, FileSystem, Option, Path, Schema, String } from "effect";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { exitCodeLogged, home, installation, platform, releaseFile, requireGlibc, slotDefault } from "./installation.ts";
import { tokenFile } from "@minekube/alchemy/Operator";
import { spawnLogged } from "./minekube-api.ts";
import { stopLeftover } from "./processes.ts";
import { localApiFlag } from "./apis.ts";
import { shownDefault } from "./help.ts";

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
  readonly api: string;
  /** Development: hosts that name no network (`localhost`, IPs) go to this network's entry. */
  readonly defaultNetwork: Option.Option<string>;
}

/** The relay's file in a release's distribution, for `platform` (`minekube-relay-<os>-<arch>`, `.exe` on Windows). */
export const relayFile = (of: string) => `minekube-relay-${of}${String.startsWith(of, "windows") ? ".exe" : ""}`;

/** Builds `minekube-relay` (`apps/platform/relay`) in the checkout at `root` in release mode and returns the binary. */
export const buildRelay = Effect.fn("buildRelay")(function* (root: string) {
  const path = yield* Path.Path;
  yield* Console.log("Building minekube-relay");
  const exitCode = yield* exitCodeLogged(ChildProcess.make("cargo", ["build", "--release", "--quiet", "-p", "relay"], { cwd: root, stdin: "ignore" }));
  if (exitCode !== 0) return yield* RelayBuildFailed.make({ exitCode });
  return path.join(root, "target/release", String.startsWith(platform, "windows") ? "minekube-relay.exe" : "minekube-relay");
});

/** The relay matching this CLI: built in a checkout, this platform's from the distribution for a release. */
export const relayBinary = Effect.gen(function* () {
  const current = yield* installation;
  if (current._tag === "Checkout") return yield* buildRelay(current.root);
  // Linked against glibc 2.17 (the natives CI job), so it runs on every Linux but those without glibc.
  yield* requireGlibc("The relay", [2, 17]);
  const binary = yield* releaseFile(current.manifest, relayFile(platform));
  yield* (yield* FileSystem.FileSystem).chmod(binary, 0o755);
  return binary;
});

/**
 * The relay's arguments and environment. It keeps its key in its working directory `directory`, and finds a relay
 * token for the API there, which `mk` renews while the scope is open.
 */
export const relayCommandLine = Effect.fn("relayCommandLine")(function* (options: RelayOptions, directory: string) {
  const path = yield* Path.Path;
  yield* tokenFile("relay", path.join(directory, "api.token"), options.api);
  const irohRelay = yield* irohRelayOf;
  const args = [
    "--listen", options.listen,
    "--relay-listen", irohRelay.listen,
    "--relay-url", irohRelay.url,
    "--key", "relay.key",
    "--api", options.api,
    "--api-token-file", "api.token",
    ...Option.match(options.defaultNetwork, { onNone: () => [], onSome: (network) => ["--default-network", network] }),
  ];
  return { args, env: {} };
});

export const relayCommand = Command.make("relay", {
  listen: Flag.String("listen").pipe(
    Flag.withDefault(slotDefault(({ relay }) => `127.0.0.1:${relay}`)),
    Flag.withMetavar("host:port"),
    shownDefault(`127.0.0.1:${defaults.relay}, moved by MINEKUBE_DEV_SLOT`),
    Flag.withDescription("Where Java players connect."),
  ),
  api: localApiFlag("The Minekube API whose networks it serves: local, a name this build knows, or a URL. Defaults to the local one (mk api)."),
  defaultNetwork: Flag.String("default-network").pipe(
    Flag.optional,
    Flag.withDescription("Development: players who type a host that names no network (localhost, an IP) join this network."),
  ),
}, ({ listen, api, defaultNetwork }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const { relay: directory } = yield* Effect.flatMap(home, devDirectoriesIn);
    const binary = yield* relayBinary;
    yield* (yield* FileSystem.FileSystem).makeDirectory(directory, { recursive: true });
    const { args, env } = yield* relayCommandLine({ listen, api, defaultNetwork }, directory);
    yield* spawner.exitCode(ChildProcess.make(binary, args, { cwd: directory, env, extendEnv: true, stdin: "inherit", stdout: "inherit", stderr: "inherit" }));
  }).pipe(Effect.scoped)
).pipe(
  Command.withShortDescription("Run a Minekube relay locally"),
  Command.withDescription(
    "Run a Minekube relay locally: Java players connect to it, and it passes them over iroh to the instances the registry names. " +
      "It works against the local API, whose relay tokens mk makes.",
  ),
);

/** Whether something on this machine listens on `port`. */
export const listening = (port: number) =>
  Effect.tryPromise({ try: () => Bun.connect({ hostname: "127.0.0.1", port, socket: { data: () => undefined } }), catch: () => "refused" }).pipe(
    Effect.map((socket) => {
      socket.end();
      return true;
    }),
    Effect.orElseSucceed(() => false),
  );

/**
 * This dev slot's relay for the networks of `api`, in the background until the scope closes, unless a relay of the slot
 * runs already (`mk relay`, `mk server --network`): where players join, or none when one ran. Players reach a network at
 * `<network>.<that address>`; a `network` given is also where the bare address leads.
 */
export const slotRelay = Effect.fn("slotRelay")(function* (api: string, network: Option.Option<string>) {
  const addresses = yield* devAddresses;
  const { relay: directory } = yield* Effect.flatMap(home, devDirectoriesIn);
  const listen = `127.0.0.1:${addresses.relay}`;
  // One a killed mk left running goes first: nothing would stop it.
  const leftover = yield* stopLeftover({ directory, marker: `--listen ${listen}`, within: "5 seconds" });
  if (Option.isSome(leftover)) yield* Console.log(`Stopped the relay a killed mk left running (process ${leftover.value})`);
  if (yield* listening(addresses.irohRelay)) return Option.none<string>();
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const binary = yield* relayBinary;
  yield* fs.makeDirectory(directory, { recursive: true });
  const { args, env } = yield* relayCommandLine({ listen, api, defaultNetwork: network }, directory);
  const log = path.join(directory, "relay.log");
  yield* Console.log(`Starting the relay on ${listen}; log in ${log}`);
  // In the process group of the mk that started it: a terminal that closes ends it too.
  yield* spawnLogged("The relay", ChildProcess.make(binary, args, { cwd: directory, env, extendEnv: true, stdin: "ignore", detached: false, forceKillAfter: "5 seconds" }), log, directory);
  return Option.some(localJoin(addresses.relay));
});
