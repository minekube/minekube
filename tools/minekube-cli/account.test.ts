import { BunHttpServer, BunServices } from "@effect/platform-bun";
import { RefreshRequest } from "@minekube/network/Registry";
import { describe, expect, test } from "bun:test";
import { Clock, ConfigProvider, Effect, FileSystem, Layer, Ref } from "effect";
import { FetchHttpClient, HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import { readSessions, save, session } from "./account.ts";

const alex = { id: "b2fd8387-c4d5-3f70-bdad-86ce5faea46a", name: "Alex" };

/** A registry that refreshes slowly and, like the real one, ends the session when a refresh token comes twice. */
const refreshing = (refreshes: Ref.Ref<number>, used: Ref.Ref<ReadonlySet<string>>) =>
  HttpRouter.add("POST", "/v1/sessions/refresh", () =>
    Effect.gen(function* () {
      const { refresh } = yield* HttpServerRequest.schemaBodyJson(RefreshRequest);
      const count = yield* Ref.updateAndGet(refreshes, (count) => count + 1);
      yield* Effect.sleep("150 millis");
      if ((yield* Ref.get(used)).has(refresh)) return HttpServerResponse.jsonUnsafe({ _tag: "Unauthorized", reason: "used before" }, { status: 401 });
      yield* Ref.update(used, (tokens) => new Set([...tokens, refresh]));
      const now = yield* Clock.currentTimeMillis;
      return HttpServerResponse.jsonUnsafe({ account: alex, access: `mka_${count}`, accessExpiresAt: now + 3600_000, refresh: `mkr_${count}`, expiresAt: now + 86400_000 });
    }).pipe(Effect.orDie));

describe("sessions", () => {
  test("two mk refreshing at once use the refresh token once and both keep the session", () =>
    Effect.runPromise(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const refreshes = yield* Ref.make(0);
      const used = yield* Ref.make<ReadonlySet<string>>(new Set());
      const registry = HttpRouter.serve(refreshing(refreshes, used), { disableLogger: true, disableListenLog: true }).pipe(
        Layer.provideMerge(BunHttpServer.layerTest),
      );
      yield* Effect.gen(function* () {
        const url = yield* HttpServer.addressFormattedWith(Effect.succeed);
        const now = yield* Clock.currentTimeMillis;
        yield* save(url, { account: alex, access: "mka_old", accessExpiresAt: now + 1000, refresh: "mkr_old", expiresAt: now + 86400_000 });

        const [first, second] = yield* Effect.all([session(url), session(url)], { concurrency: "unbounded" });
        const refreshed = yield* Ref.get(refreshes);
        expect(refreshed).toBe(1);
        expect(first.access).toBe("mka_1");
        expect(second.access).toBe("mka_1");
        const sessions = yield* readSessions;
        expect(sessions[url]?.refresh).toBe("mkr_1");
      }).pipe(
        // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test is the entry point; these layers need the home and counters it made above.
        Effect.provide([registry, FetchHttpClient.layer, ConfigProvider.layer(ConfigProvider.fromUnknown({ MINEKUBE_HOME: home }))]),
      );
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))));
});
