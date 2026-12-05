// What the Velocity runtime promises every network bundle, checked on the running dev network
// (`mk server --network`) through status pings. Run with `bun run test:e2e` from the repo root.
// No network feature is tested here.
import { BunServices } from "@effect/platform-bun";
import { buildNetwork, defaultProxy, installNetwork } from "@minekube/cli/dev";
import { network } from "@minekube/cli/server";
import { motd } from "@minekube/cli/status";
import { describe, expect, test } from "bun:test";
import { Data, Effect, FileSystem, Path, Schedule } from "effect";

class Unexpected extends Data.TaggedError("Unexpected")<{ readonly message: string }> {}

const id = "runtime-probe";
const description = "Minekube network dev proxy";

/** The dev proxy and the probe bundle, built once for all tests. */
const setup = Effect.runSync(Effect.cached(Effect.gen(function* () {
  const proxy = yield* defaultProxy;
  const probe = yield* buildNetwork(`${import.meta.dir}/probe`);
  return { proxy, probe, next: `${probe}\n// next revision\n` };
})));

const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
  Effect.runPromise(effect.pipe(Effect.provide(BunServices.layer)));

const revision = (bundle: string) => new Bun.CryptoHasher("sha256").update(bundle).digest("hex").slice(0, 8);
const thread = "Minekube Network";
const expected = (bundle: string) => {
  const current = revision(bundle);
  return `${description} | probe ${current} event=${thread} command=${thread} ran=true future=${thread} scheduled=${thread} supplied=${thread} callback=${thread} commands=probe-${current} channels=probe:${current}`;
};
const install = (bundle: string) => Effect.flatMap(setup, ({ proxy }) => installNetwork(proxy, id, bundle));
const log = Effect.flatMap(setup, ({ proxy }) => Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(`${proxy}/logs/latest.log`)));

/** Pings the proxy until its description satisfies `accept`, for up to five seconds. */
const ping = (accept: (reply: string) => boolean) =>
  motd("127.0.0.1", network.proxy.port).pipe(
    Effect.filterOrFail(accept, (reply) => new Unexpected({ message: `unexpected description: ${JSON.stringify(reply)}` })),
    Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 50 }),
  );

/** Waits until the log, past `offset`, contains `text`, for up to five seconds. */
const logged = (offset: number, text: string) =>
  log.pipe(
    Effect.filterOrFail((current) => current.slice(offset).includes(text), () => new Unexpected({ message: `not logged: ${text}` })),
    Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 50 }),
  );

describe("Velocity runtime", () => {
  test("installs a bundle without a restart and brings events, commands and futures onto the runtime's thread", () =>
    run(Effect.gen(function* () {
      const { probe } = yield* setup;
      yield* install(probe);
      expect(yield* ping((reply) => reply.includes(revision(probe)))).toBe(expected(probe));
    })));

  test("a new revision replaces the old one and releases its listeners, commands and channels", () =>
    run(Effect.gen(function* () {
      const { next } = yield* setup;
      yield* install(next);
      expect(yield* ping((reply) => reply.includes(revision(next)))).toBe(expected(next));
    })));

  test("the same bundle written again is not reloaded", () =>
    run(Effect.gen(function* () {
      const { next } = yield* setup;
      const before = (yield* log).length;
      yield* install(next);
      yield* Effect.sleep("2 seconds"); // several sync passes
      expect((yield* log).slice(before)).not.toContain(`Reloaded ${id}`);
      expect(yield* ping(() => true)).toBe(expected(next));
    })));

  test("a bundle that fails to load is rejected and the running revision stays", () =>
    run(Effect.gen(function* () {
      const { next } = yield* setup;
      const before = (yield* log).length;
      yield* install("throw new Error('broken on purpose');");
      yield* logged(before, `${id}: bundle rejected`);
      expect(yield* ping(() => true)).toBe(expected(next));
    })));

  test("deleting the bundle uninstalls it with everything it registered", () =>
    run(Effect.gen(function* () {
      const { proxy } = yield* setup;
      const fs = yield* FileSystem.FileSystem;
      yield* fs.remove(`${proxy}/plugins/minekube-network/bundles/${id}.js`);
      expect(yield* ping((reply) => !reply.includes("probe"))).toBe(description);
    })));
});
