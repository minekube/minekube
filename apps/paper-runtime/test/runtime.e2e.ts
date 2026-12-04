// What the runtime promises every game, checked on the running dev server (`mk server`).
// Run with `bun run --cwd apps/paper-runtime test:e2e`. No game feature is tested here.
import { buildGame, defaultServer, installGame } from "@minekube/cli/dev";
import { rcon } from "@minekube/cli/rcon";
import { readProperties } from "@minekube/cli/server";
import { motd } from "@minekube/cli/status";
import { BunServices } from "@effect/platform-bun";
import { beforeAll, describe, expect, test } from "bun:test";
import { Effect, FileSystem, Path, Schedule } from "effect";

const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
  Effect.runPromise(effect.pipe(Effect.provide(BunServices.layer)));

const id = "runtime-probe";
let server = "";
let probe = "";
let target = { host: "127.0.0.1", port: 25575, password: "" };

const revision = (bundle: string) => new Bun.CryptoHasher("sha256").update(bundle).digest("hex").slice(0, 8);
const install = (bundle: string) => run(installGame(server, id, bundle));
/** Asks the probe over RCON until `accept` holds, for up to five seconds. */
const ask = (accept: (reply: string) => boolean) =>
  Effect.runPromise(rcon(target, "probe").pipe(
    Effect.filterOrFail(accept, (reply) => new Error(`unexpected reply: ${JSON.stringify(reply)}`)),
    Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 50 }),
  ));
const expected = (bundle: string) => `probe ${revision(bundle)} primary=true dust=1.4 sound=minecraft:entity.player.levelup same`;
const log = () => Bun.file(`${server}/logs/latest.log`).text();

beforeAll(async () => {
  server = await run(defaultServer);
  const properties = await run(readProperties(server));
  target = { ...target, port: Number(properties.get("rcon.port")), password: properties.get("rcon.password") ?? "" };
  probe = await run(buildGame(`${import.meta.dir}/probe`));
});

describe("Paper runtime", () => {
  test("installs a game without a restart, converts JS numbers to float, and maps registry values to keys", async () => {
    await install(probe);
    expect(await ask((reply) => reply.includes(revision(probe)))).toBe(expected(probe));
  });

  test("a new revision replaces the old one and releases its listeners", async () => {
    const next = `${probe}\n// next revision\n`;
    await install(next);
    const reply = await ask((reply) => reply.includes(revision(next)));
    expect(reply).toBe(expected(next));
  });

  test("a bundle that fails to load is rejected and the running revision stays", async () => {
    const running = `${probe}\n// next revision\n`;
    const before = (await log()).length;
    await install("throw new Error('broken on purpose');");
    await Effect.runPromise(Effect.promise(log).pipe(
      Effect.filterOrFail((text) => text.slice(before).includes(`${id}: bundle rejected`), () => new Error("no rejection logged")),
      Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 50 }),
    ));
    expect(await ask(() => true)).toBe(expected(running));
  });

  test("events Paper fires on another thread reach the game on the server thread", async () => {
    const running = `${probe}\n// next revision\n`;
    expect(await Effect.runPromise(motd("127.0.0.1", 25569))).toBe(expected(running));
  });

  test("deleting the bundle uninstalls the game and its listeners", async () => {
    await run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.remove(`${server}/plugins/MinekubeGames/games/${id}.js`);
    }));
    const reply = await ask((reply) => !reply.startsWith("probe"));
    expect(reply).not.toContain("probe ");
    expect(await Effect.runPromise(motd("127.0.0.1", 25569))).toBe("Minekube Games dev server");
  });
});
