// Screenshots of the hub in a real client: installs the hub on the Minestom dev server of your slot, has a client in a
// daemon started here take the arrival, the login key, the board and the login dialog (`bot/client/shots.ts`), and
// copies them into `.dev/hub/`. The server must be the login server, for the dialog's code:
// `MINEKUBE_DEV_SLOT=2 JAVA_TOOL_OPTIONS=-Dminestom.entity-view-distance=8 mk server --platform minestom --login-server`,
// then `MINEKUBE_DEV_SLOT=2 bun apps/networks/hub/test/screenshots.ts`.
import { BunHttpServer, BunRuntime, BunServices } from "@effect/platform-bun";
import { Api } from "@minekube/cli/api";
import * as Daemon from "@minekube/cli/daemon";
import { defaultMinestom, installMinestomBundle } from "@minekube/cli/dev";
import { loginKeys } from "@minekube/alchemy";
import * as Build from "@minekube/alchemy/Build";
import * as Vite from "@minekube/alchemy/Vite";
import { devAddresses, localApi } from "@minekube/alchemy/DevSlot";
import { Clock, Console, Effect, FileSystem, Layer, Option, Path, Schedule, String } from "effect";
import { Digest } from "effect/crypto";
import { FetchHttpClient, HttpRouter } from "effect/http";
import { HttpApiClient } from "effect/http-api";

const id = "hub";
const player = "HubCamera";
const shots = ["arrival", "key", "board", "dialog"] as const;

const daemon = HttpRouter.serve(Daemon.layer().pipe(Layer.provide([FetchHttpClient.layer, Digest.layerWebCrypto])), { disableLogger: true, disableListenLog: true }).pipe(
  Layer.provideMerge(BunHttpServer.layerTest),
);

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const server = yield* defaultMinestom;
  const { port } = (yield* devAddresses).server;
  const minekube = yield* localApi;
  const hub = yield* Build.bundleOfClass({
    main: path.join(import.meta.dir, "../src/game.ts"),
    name: "hub",
    platform: "minestom",
    env: { [loginKeys.api]: minekube, [loginKeys.command]: `mk login --api ${minekube} --code` },
  });
  yield* installMinestomBundle(server, id, hub);
  yield* Effect.sleep("10 seconds");
  const api = yield* HttpApiClient.make(Api);
  yield* api.clients.remove({ params: { name: player } }).pipe(Effect.ignore);
  const bot = yield* Vite.bundle({ root: import.meta.dir, entry: "bot/client/shots.ts", prelude: Vite.preludes.client });
  const started = yield* Clock.currentTimeMillis;
  const client = yield* api.clients.create({ payload: { name: player, server: `localhost:${port}`, bundles: { shots: bot } } });
  yield* Effect.addFinalizer(() => api.clients.remove({ params: { name: player } }).pipe(Effect.ignore));
  // Done once the client's log, written since it was made here, says so.
  const file = path.join(client.directory, "logs/latest.log");
  const log = Effect.gen(function* () {
    const info = yield* fs.stat(file);
    const written = Option.getOrElse(Option.map(info.mtime, (at) => at.getTime()), () => 0);
    return written >= started ? yield* fs.readFileString(file) : "";
  }).pipe(Effect.orElseSucceed(() => ""));
  yield* log.pipe(
    Effect.filterOrFail((text) => String.includes(text, "hub-shot done"), () => "not done"),
    Effect.retry({ schedule: Schedule.spaced("1 second"), times: 600 }),
  );
  const out = path.join(import.meta.dir, "../../../../.dev/hub");
  yield* fs.makeDirectory(out, { recursive: true });
  for (const shot of shots) {
    const target = path.join(out, `hub-${shot}.png`);
    yield* fs.copyFile(path.join(client.directory, "screenshots", `hub-${shot}.png`), target);
    yield* Console.log(target);
  }
});

program.pipe(Effect.scoped, Effect.provide(daemon.pipe(Layer.provideMerge(BunServices.layer))), BunRuntime.runMain);
