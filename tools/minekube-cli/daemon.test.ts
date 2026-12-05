import { BunHttpServer, BunServices } from "@effect/platform-bun";
import { describe, expect, test } from "bun:test";
import { Deferred, Effect, FileSystem, Layer, Schedule, Stream } from "effect";
import { HttpRouter } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { Api } from "./api.ts";
import { Launcher, routes } from "./daemon.ts";

const hello = JSON.stringify({ _tag: "Hello", version: 2, host: "native" });

/**
 * Runs `f` against the daemon over real HTTP, with a fake client: a process that writes a log line
 * and a recording, then runs until the test completes `exit`.
 */
const run = <A, E>(f: (api: HttpApiClient.ForApi<typeof Api>, exit: Deferred.Deferred<number>) => Effect.Effect<A, E>) =>
  Effect.runPromise(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped();
    const exit = yield* Deferred.make<number>();
    const launcher = Layer.succeed(Launcher, Launcher.of({
      directory: (name) => Effect.succeed(`${root}/${name}`),
      launch: ({ name }) =>
        Effect.gen(function* () {
          yield* fs.makeDirectory(`${root}/${name}/logs`, { recursive: true });
          yield* fs.writeFileString(`${root}/${name}/logs/latest.log`, "[client] started\n");
          yield* fs.makeDirectory(`${root}/${name}/minekube/recordings/bot`, { recursive: true });
          yield* fs.writeFileString(`${root}/${name}/minekube/recordings/bot/run.ndjson`, `${hello}\n`);
          return { exitCode: Deferred.await(exit) };
        }).pipe(Effect.orDie),
    }));
    return yield* Effect.flatMap(HttpApiClient.make(Api), (api) => f(api, exit)).pipe(
      Effect.provide(HttpRouter.serve(routes.pipe(Layer.provide(launcher)), { disableLogger: true, disableListenLog: true }).pipe(Layer.provideMerge(BunHttpServer.layerTest))),
    );
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer)));

describe("Minekube daemon", () => {
  test("starts a client, lists it, refuses a second one by the same name, and stops it", () =>
    run((api) =>
      Effect.gen(function* () {
        expect(yield* api.clients.list()).toEqual([]);
        const created = yield* api.clients.create({ payload: { name: "Tester", server: "localhost:25569" } });
        expect(created.state).toBe("starting");
        const listed = yield* api.clients.list().pipe(
          Effect.repeat({ until: (clients) => clients[0]?.state === "running", schedule: Schedule.spaced("10 millis"), times: 500 }),
        );
        expect(listed.map((client) => [client.name, client.state])).toEqual([["Tester", "running"]]);
        const again = yield* api.clients.create({ payload: { name: "Tester", server: "localhost:25569" } }).pipe(Effect.flip);
        expect(again._tag).toBe("ClientExists");
        yield* api.clients.remove({ params: { name: "Tester" } });
        expect(yield* api.clients.list()).toEqual([]);
        expect((yield* api.clients.get({ params: { name: "Tester" } }).pipe(Effect.flip))._tag).toBe("ClientNotFound");
      })
    ));

  test("streams the client's state, log and recordings until it exits", () =>
    run((api, exit) =>
      Effect.gen(function* () {
        yield* api.clients.create({ payload: { name: "Tester", server: "localhost:25569" } });
        const events = yield* api.clients.events({ params: { name: "Tester" } });
        const seen = yield* events.pipe(
          Stream.tap((event) => event._tag === "Recorded" ? Deferred.succeed(exit, 0) : Effect.void),
          Stream.runCollect,
        );
        const tags = seen.map((event) => event._tag === "State" ? `State:${event.state}` : event._tag);
        expect(tags).toContain("State:running");
        expect(seen).toContainEqual({ _tag: "Log", line: "[client] started" });
        expect(seen).toContainEqual({ _tag: "Recorded", bundle: "bot", frame: { _tag: "Hello", version: 2, host: "native" } });
        expect(tags.at(-1)).toBe("State:exited");
      })
    ));

  test("installs, lists and uninstalls a client's bundles", () =>
    run((api) =>
      Effect.gen(function* () {
        yield* api.clients.create({ payload: { name: "Tester", server: "localhost:25569" } });
        yield* api.bundles.install({ params: { name: "Tester", bundle: "bot" }, payload: "export default 1;" });
        expect(yield* api.bundles.list({ params: { name: "Tester" } })).toEqual(["bot"]);
        yield* api.bundles.uninstall({ params: { name: "Tester", bundle: "bot" } });
        expect(yield* api.bundles.list({ params: { name: "Tester" } })).toEqual([]);
        const missing = yield* api.bundles.list({ params: { name: "Nobody" } }).pipe(Effect.flip);
        expect(missing._tag).toBe("ClientNotFound");
      })
    ));
});
