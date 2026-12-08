// Screenshots of the hall in a real client, to set beside the previews: installs the hall on the Minestom dev server
// of your slot, has a client in a daemon started here stand at each preview camera, and copies its screenshots into
// `.dev/world/` as `hall-<camera>-client.png`. `MINEKUBE_DEV_SLOT=9 bun apps/networks/hub/test/world/screenshots.ts`.
import { BunHttpServer, BunRuntime, BunServices } from "@effect/platform-bun";
import { Api } from "@minekube/cli/api";
import * as Daemon from "@minekube/cli/daemon";
import { defaultMinestom, installMinestomBundle } from "@minekube/cli/dev";
import * as Vite from "@minekube/alchemy/Vite";
import { devAddresses } from "@minekube/alchemy/DevSlot";
import { Clock, Console, Effect, FileSystem, Layer, Option, Path, Schedule, String } from "effect";
import { Digest } from "effect/crypto";
import { FetchHttpClient, HttpRouter } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { cameras } from "./cameras.ts";

const id = "world-hall";
const player = "HallCamera";

const daemon = HttpRouter.serve(Daemon.layer().pipe(Layer.provide([FetchHttpClient.layer, Digest.layerWebCrypto])), { disableLogger: true, disableListenLog: true }).pipe(
  Layer.provideMerge(BunHttpServer.layerTest),
);

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const server = yield* defaultMinestom;
  const { port } = (yield* devAddresses).server;
  const game = yield* Vite.bundle({ root: path.join(import.meta.dir, "../.."), entry: "test/world/minestom/hall.ts", prelude: Vite.preludes.minestom });
  yield* installMinestomBundle(server, id, game);
  yield* Effect.addFinalizer(() => fs.remove(path.join(server, "minekube/bundles", `${id}.js`), { force: true }).pipe(Effect.ignore));
  yield* Effect.sleep("5 seconds");
  const api = yield* HttpApiClient.make(Api);
  yield* api.clients.remove({ params: { name: player } }).pipe(Effect.ignore);
  const bot = yield* Vite.bundle({ root: import.meta.dir, entry: "client/screenshots.ts", prelude: Vite.preludes.client });
  const started = yield* Clock.currentTimeMillis;
  const client = yield* api.clients.create({ payload: { name: player, server: `localhost:${port}`, bundles: { screenshots: bot } } });
  yield* Effect.addFinalizer(() => api.clients.remove({ params: { name: player } }).pipe(Effect.ignore));
  // Done once the client's log, written since it was made here, says so: a client of the same name made before left
  // its log and screenshots behind.
  const log = Effect.gen(function* () {
    const info = yield* fs.stat(path.join(client.directory, "logs/latest.log"));
    const written = Option.getOrElse(Option.map(info.mtime, (at) => at.getTime()), () => 0);
    return written >= started ? yield* fs.readFileString(path.join(client.directory, "logs/latest.log")) : "";
  }).pipe(Effect.orElseSucceed(() => ""));
  yield* log.pipe(
    Effect.filterOrFail((text) => String.includes(text, "hall-shot done"), () => "not done"),
    Effect.retry({ schedule: Schedule.spaced("1 second"), times: 600 }),
  );
  const out = path.join(import.meta.dir, "../../../../../.dev/world");
  yield* fs.makeDirectory(out, { recursive: true });
  for (const camera of cameras) {
    const target = path.join(out, `hall-${camera.name}-client.png`);
    yield* fs.copyFile(path.join(client.directory, "screenshots", `hall-${camera.name}.png`), target);
    yield* Console.log(target);
  }
});

program.pipe(Effect.scoped, Effect.provide(daemon.pipe(Layer.provideMerge(BunServices.layer))), BunRuntime.runMain);
