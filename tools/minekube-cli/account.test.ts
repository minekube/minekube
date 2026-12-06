import { BunServices } from "@effect/platform-bun";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, FileSystem, Path } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { readSessions, save, session } from "./account.ts";

const alex = { id: "b2fd8387-c4d5-3f70-bdad-86ce5faea46a", name: "Alex" };
const home = mkdtempSync(join(tmpdir(), "mk-account-"));
process.env.MINEKUBE_HOME = home;
afterAll(() => rmSync(home, { recursive: true, force: true }));

/** A registry that refreshes slowly and, like the real one, ends the session when a refresh token comes twice. */
const registry = () => {
  const used = new Set<string>();
  let refreshes = 0;
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const { refresh } = (await request.json()) as { refresh: string };
      refreshes++;
      await Bun.sleep(150);
      if (used.has(refresh)) return Response.json({ _tag: "Unauthorized", reason: "used before" }, { status: 401 });
      used.add(refresh);
      return Response.json({ account: alex, access: `mka_${refreshes}`, accessExpiresAt: Date.now() + 3600_000, refresh: `mkr_${refreshes}`, expiresAt: Date.now() + 86400_000 });
    },
  });
  return { url: `http://localhost:${server.port}`, refreshes: () => refreshes, stop: () => server.stop(true) };
};

const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | HttpClient.HttpClient>) =>
  Effect.runPromise(effect.pipe(Effect.provide([BunServices.layer, FetchHttpClient.layer])));

describe("sessions", () => {
  test("two mk refreshing at once use the refresh token once and both keep the session", async () => {
    const fake = registry();
    const expiring = { account: alex, access: "mka_old", accessExpiresAt: Date.now() + 1000, refresh: "mkr_old", expiresAt: Date.now() + 86400_000 };
    await run(save(fake.url, expiring));

    const [first, second] = await run(Effect.all([session(fake.url), session(fake.url)], { concurrency: "unbounded" }));
    expect(fake.refreshes()).toBe(1);
    expect(first.access).toBe("mka_1");
    expect(second.access).toBe("mka_1");
    expect((await run(readSessions))[fake.url]?.refresh).toBe("mkr_1");
    await fake.stop();
  });
});
