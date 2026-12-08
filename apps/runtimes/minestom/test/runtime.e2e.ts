// What the Minestom runtime promises every game, checked on the running Minestom dev server (`mk server --platform
// minestom`) through status pings. Run with `bun run test:e2e:minestom` from the repo root. No feature of a game is
// tested here; `client.e2e.ts` has a player join the probe's world.
import { BunServices } from "@effect/platform-bun";
import { defaultMinestom, installMinestomBundle } from "@minekube/cli/dev";
import { profilerPromises } from "@minekube/cli/profiler-e2e";
import { motd } from "@minekube/cli/status";
import * as Vite from "@minekube/alchemy/Vite";
import { devAddresses } from "@minekube/alchemy/DevSlot";
import { describe, expect, test } from "bun:test";
import { networkInterfaces } from "node:os";
import { Array, Effect, FileSystem, Option, Path, Record, Schedule, Schema, String } from "effect";

class Unexpected extends Schema.TaggedError<Unexpected, { readonly brand: unique symbol }>()("Unexpected", { message: Schema.String }) {}

/** A string as a JavaScript string literal, for messages. */
const stringLiteral = Schema.encodeEffect(Schema.fromJsonString(Schema.String));

const id = "runtime-probe";

/** The Minestom dev server and the probe game, built once for all tests. */
const setup = Effect.runSync(Effect.cached(Effect.gen(function* () {
  const server = yield* defaultMinestom;
  const probe = yield* Vite.bundle({ root: `${import.meta.dir}/probe`, entry: "minestom/game.ts", prelude: Vite.preludes.minestom });
  return { server, probe, next: `${probe}\n// next revision\n` };
})));

/** This machine's address on its network, as another computer there reaches it, if it has one. */
const lanAddress = Array.findFirst(Array.flatten(Array.map(Record.values(networkInterfaces()), (entries) => entries ?? [])), (entry) => entry.family === "IPv4" && !entry.internal);

/** Whether a server answers at `host`:`port`. */
const answers = (host: string, port: number) =>
  Effect.tryPromise({ try: () => Bun.connect({ hostname: host, port, socket: { data: () => undefined } }), catch: () => "refused" }).pipe(
    Effect.timeout("2 seconds"),
    Effect.map((socket) => {
      socket.end();
      return true;
    }),
    Effect.orElseSucceed(() => false),
  );

const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
  Effect.runPromise(effect.pipe(Effect.provide(BunServices.layer)));

const revision = (bundle: string) => String.slice(new Bun.CryptoHasher("sha256").update(bundle).digest("hex"), 0, 8);
const thread = "Minekube Bundles";
/** The probe's report without when it started, which differs from run to run, and what it tells for `notices.e2e.ts`. */
const withoutStart = String.replace(/ started=[0-9]+ .*$/, "");
const expected = (bundle: string) => {
  const current = revision(bundle);
  return `probe ${current} event=${thread} generator=${thread} callback=${thread} command=${thread} ran=SUCCESS scheduled=${thread} supplied=${thread} commands=probe-${current} countdown=3 welcomed=`;
};
const install = (bundle: string) => Effect.flatMap(setup, ({ server }) => installMinestomBundle(server, id, bundle));

/** The probe's report in the server's status, the part of its description after Minestom's own. */
const report = String.replace(/^[^|]*\|\s*/, "");

/** Pings the server until its description satisfies `accept`, for up to ten seconds. */
const ping = (accept: (reply: string) => boolean) =>
  Effect.flatMap(devAddresses, (addresses) => motd("127.0.0.1", addresses.server.port)).pipe(
    Effect.filterOrElse(accept, (reply) =>
      Effect.flatMap(stringLiteral(reply), (quoted) => Effect.fail(Unexpected.make({ message: `unexpected description: ${quoted}` })))),
    Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 100 }),
  );

describe("Minestom runtime", () => {
  test("the private dev server answers on this machine only: nobody else on its network can join it as anyone", () =>
    run(Effect.gen(function* () {
      const { port } = (yield* devAddresses).server;
      const local = yield* answers("127.0.0.1", port);
      expect(local).toBe(true);
      if (Option.isSome(lanAddress)) {
        const lan = yield* answers(lanAddress.value.address, port);
        expect(lan).toBe(false);
      }
    })));

  test("installs a bundle without a restart and brings events, generators, commands, tasks, futures and timers onto the runtime's thread", () =>
    run(Effect.gen(function* () {
      const { probe } = yield* setup;
      yield* install(probe);
      // The countdown ticks three times, 100 ms apart, then stops with the Model.
      const reply = yield* ping((answer) => String.includes(answer, revision(probe)) && String.includes(answer, "countdown=3"));
      expect(withoutStart(report(reply))).toBe(expected(probe));
    })));

  test("a new revision replaces the old one and releases its listeners and commands, while its world stays", () =>
    run(Effect.gen(function* () {
      const { next } = yield* setup;
      yield* install(next);
      const reply = yield* ping((answer) => String.includes(answer, revision(next)) && String.includes(answer, "countdown=3"));
      expect(withoutStart(report(reply))).toBe(expected(next));
    })));

  // Its countdown stopped too: a timer that ran on would change the report.
  test("the same bundle written again is not reloaded", () =>
    run(Effect.gen(function* () {
      const { next } = yield* setup;
      const before = yield* ping(String.includes(revision(next)));
      yield* install(next);
      yield* Effect.sleep("2 seconds"); // several sync passes
      const after = yield* ping(() => true);
      expect(after).toBe(before);
    })));

  test("a bundle that fails to load is rejected and the running revision stays", () =>
    run(Effect.gen(function* () {
      const { next } = yield* setup;
      const before = yield* ping(String.includes(revision(next)));
      yield* install("throw new Error('broken on purpose');");
      yield* Effect.sleep("2 seconds");
      const after = yield* ping(() => true);
      expect(after).toBe(before);
    })));

  test("the profiler of the dev server answers its token only, and a swap of the bundle shows in its JS profile and a clean JFR", () =>
    run(Effect.gen(function* () {
      const { next } = yield* setup;
      const profiled = `${next}\n// profiled\n`;
      yield* profilerPromises({ id, install: install(profiled), revision: Effect.succeed(revision(next)) });
      yield* ping(String.includes(revision(profiled)));
    })), 60_000);

  test("deleting the bundle uninstalls it with everything it registered", () =>
    run(Effect.gen(function* () {
      const { server } = yield* setup;
      const fs = yield* FileSystem.FileSystem;
      yield* fs.remove(`${server}/minekube/bundles/${id}.js`);
      const reply = yield* ping((answer) => !String.includes(answer, "probe"));
      expect(reply).not.toContain("|");
    })));
});
