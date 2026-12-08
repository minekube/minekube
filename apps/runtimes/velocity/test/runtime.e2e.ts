// What the Velocity runtime promises every proxy bundle, checked on the running dev network
// (`mk server --network`) through status pings. Run with `bun run test:e2e` from the repo root.
// No feature of a proxy bundle is tested here.
import { BunServices } from "@effect/platform-bun";
import { defaultProxy, installProxyBundle } from "@minekube/cli/dev";
import * as Vite from "@minekube/alchemy/Vite";
import { devNetwork } from "@minekube/cli/server";
import { motd } from "@minekube/cli/status";
import { describe, expect, test } from "bun:test";
import { Effect, FileSystem, Path, Schedule, Schema, String } from "effect";

class Unexpected extends Schema.TaggedError<Unexpected, { readonly brand: unique symbol }>()("Unexpected", { message: Schema.String }) {}

/** A string as a JavaScript string literal, for messages. */
const stringLiteral = Schema.encodeEffect(Schema.fromJsonString(Schema.String));

const id = "runtime-probe";
const description = "Minekube network dev proxy";

/** The dev proxy and the probe bundle, built once for all tests. */
const setup = Effect.runSync(Effect.cached(Effect.gen(function* () {
  const proxy = yield* defaultProxy;
  const probe = yield* Vite.bundle({ root: `${import.meta.dir}/probe`, entry: "proxy/velocity.ts", prelude: Vite.preludes.velocity });
  return { proxy, probe, next: `${probe}\n// next revision\n` };
})));

const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
  Effect.runPromise(effect.pipe(Effect.provide(BunServices.layer)));

const revision = (bundle: string) => String.slice(new Bun.CryptoHasher("sha256").update(bundle).digest("hex"), 0, 8);
const thread = "Minekube Bundles";
const expected = (bundle: string) => {
  const current = revision(bundle);
  return `${description} | probe ${current} event=${thread} command=${thread} ran=true future=${thread} scheduled=${thread} supplied=${thread} callback=${thread} commands=probe-${current} channels=probe:${current}`;
};
const install = (bundle: string) => Effect.flatMap(setup, ({ proxy }) => installProxyBundle(proxy, id, bundle));
const log = Effect.flatMap(setup, ({ proxy }) => Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(`${proxy}/logs/latest.log`)));

/** Pings the proxy until its description satisfies `accept`, for up to five seconds. */
const ping = (accept: (reply: string) => boolean) =>
  Effect.flatMap(devNetwork, (network) => motd("127.0.0.1", network.proxy.port)).pipe(
    Effect.filterOrElse(accept, (reply) =>
      Effect.flatMap(stringLiteral(reply), (quoted) => Effect.fail(Unexpected.make({ message: `unexpected description: ${quoted}` })))),
    Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 50 }),
  );

/** Waits until the log, past `offset`, contains `text`, for up to five seconds. */
const logged = (offset: number, text: string) =>
  log.pipe(
    Effect.filterOrFail((current) => String.includes(String.slice(current, offset), text), () => Unexpected.make({ message: `not logged: ${text}` })),
    Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 50 }),
  );

describe("Velocity runtime", () => {
  test("installs a bundle without a restart and brings events, commands and futures onto the runtime's thread", () =>
    run(Effect.gen(function* () {
      const { probe } = yield* setup;
      yield* install(probe);
      const reply = yield* ping(String.includes(revision(probe)));
      expect(reply).toBe(expected(probe));
    })));

  test("a new revision replaces the old one and releases its listeners, commands and channels", () =>
    run(Effect.gen(function* () {
      const { next } = yield* setup;
      yield* install(next);
      const reply = yield* ping(String.includes(revision(next)));
      expect(reply).toBe(expected(next));
    })));

  test("the same bundle written again is not reloaded", () =>
    run(Effect.gen(function* () {
      const { next } = yield* setup;
      const before = yield* Effect.map(log, String.length);
      yield* install(next);
      yield* Effect.sleep("2 seconds"); // several sync passes
      const after = yield* log;
      expect(String.slice(after, before)).not.toContain(`Reloaded ${id}`);
      const reply = yield* ping(() => true);
      expect(reply).toBe(expected(next));
    })));

  test("a bundle that fails to load is rejected and the running revision stays", () =>
    run(Effect.gen(function* () {
      const { next } = yield* setup;
      const before = yield* Effect.map(log, String.length);
      yield* install("throw new Error('broken on purpose');");
      yield* logged(before, `${id}: bundle rejected`);
      const reply = yield* ping(() => true);
      expect(reply).toBe(expected(next));
    })));

  test("deleting the bundle uninstalls it with everything it registered", () =>
    run(Effect.gen(function* () {
      const { proxy } = yield* setup;
      const fs = yield* FileSystem.FileSystem;
      yield* fs.remove(`${proxy}/plugins/minekube/bundles/${id}.js`);
      const reply = yield* ping((answer) => !String.includes(answer, "probe"));
      expect(reply).toBe(description);
    })));
});
