// A player joins a game on Minestom: the official client of the Minecraft version Minestom speaks, started by the
// daemon as `mk client --minecraft` does, joins the Minestom dev server (`mk server --platform minestom`), which runs
// the probe game. The probe puts the player into the flat world it made and welcomes them; the client must show the
// welcome, and the probe must name them. Run with `bun run test:e2e:minestom` from the repo root; it opens a window
// and downloads the client on the first run.
//
// Minestom speaks one Minecraft version, and not always the one the Minekube client runtime (Fabric) is built for:
// so the client here is Mojang's own, which runs no bundles and is checked by what its log shows.
import { BunHttpServer, BunServices } from "@effect/platform-bun";
import { Api } from "@minekube/cli/api";
import * as Daemon from "@minekube/cli/daemon";
import { defaultMinestom, installMinestomBundle } from "@minekube/cli/dev";
import { motd } from "@minekube/cli/status";
import * as Vite from "@minekube/alchemy/Vite";
import { devAddresses } from "@minekube/alchemy/DevSlot";
import { expect, test } from "bun:test";
import { Array, Effect, FileSystem, Layer, Path, Schedule, Schema, Stream, String } from "effect";
import { Digest } from "effect/crypto";
import { FetchHttpClient, HttpRouter } from "effect/http";
import { HttpApiClient } from "effect/http-api";

class NotYet extends Schema.TaggedError<NotYet, { readonly brand: unique symbol }>()("NotYet", { waitingFor: Schema.String }) {}

/** The Minecraft version Minestom speaks, as its runtime's `gradle.properties` pins Minestom (`minestomVersion`). */
const minecraft = "26.3";
const id = "runtime-probe";
const player = "MinestomProbe";

const daemon = HttpRouter.serve(Daemon.layer().pipe(Layer.provide([FetchHttpClient.layer, Digest.layerWebCrypto])), { disableLogger: true, disableListenLog: true }).pipe(
  Layer.provideMerge(BunHttpServer.layerTest),
);

/** Retries `check` every 250 ms until it holds, for up to `seconds`. */
const until = <A, E, R>(waitingFor: string, check: Effect.Effect<A | undefined, E, R>, seconds: number) =>
  check.pipe(
    Effect.filterOrFail((value): value is A => value !== undefined, () => NotYet.make({ waitingFor })),
    Effect.retry({ schedule: Schedule.spaced("250 millis"), times: seconds * 4, while: Schema.is(NotYet) }),
  );

const revision = (bundle: string) => String.slice(new Bun.CryptoHasher("sha256").update(bundle).digest("hex"), 0, 8);

test(`a ${minecraft} client joins the probe's world on Minestom and is welcomed`, () =>
  Effect.runPromise(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const server = yield* defaultMinestom;
    const { port } = (yield* devAddresses).server;
    const probe = yield* Vite.bundle({ root: path.join(import.meta.dir, "probe"), entry: "minestom/game.ts", prelude: Vite.preludes.minestom });
    yield* installMinestomBundle(server, id, probe);
    yield* Effect.addFinalizer(() => fs.remove(path.join(server, "minekube/bundles", `${id}.js`), { force: true }).pipe(Effect.ignore));
    yield* until("the probe", Effect.map(motd("127.0.0.1", port), (description) => String.includes(description, `probe ${revision(probe)}`) || undefined), 30);

    const api = yield* HttpApiClient.make(Api);
    yield* api.clients.remove({ params: { name: player } }).pipe(Effect.ignore);
    yield* api.clients.create({ payload: { name: player, server: `localhost:${port}`, minecraft } });
    yield* Effect.addFinalizer(() => api.clients.remove({ params: { name: player } }).pipe(Effect.ignore));

    // The log of the client this test started, as the daemon streams it once that client runs: never the one an earlier
    // client of the same name left, which a new client archives only a few seconds into its start. The first run
    // downloads the client; booting takes the better part of a minute.
    const welcome = `[CHAT] Welcome to the Minestom probe ${revision(probe)}`;
    const events = yield* api.clients.events({ params: { name: player } });
    const lines = yield* events.pipe(
      Stream.flatMap((event) =>
        event._tag === "State" && (event.state === "exited" || event.state === "failed")
          ? Stream.die(new Error(`the client ${event.state} before the welcome: ${event.message ?? event.exitCode}`))
          : event._tag === "Log" ? Stream.make(event.line) : Stream.empty
      ),
      Stream.takeUntil((line) => String.includes(line, welcome)),
      Stream.runCollect,
      Effect.timeout("10 minutes"),
    );
    expect(Array.some(lines, String.includes(welcome))).toBe(true);
    const description = yield* motd("127.0.0.1", port);
    expect(description).toContain(`welcomed=${player}`);
    expect(Array.filter(lines, String.includes("Disconnected"))).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(daemon.pipe(Layer.provideMerge(BunServices.layer))))), 900_000);
