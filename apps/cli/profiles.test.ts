import { BunHttpServer, BunServices } from "@effect/platform-bun";
import { describe, expect, test } from "bun:test";
import { Array, Effect, FileSystem, Layer, Option, Redacted, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpRouter } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { Api, ProfileStatus, secretHeader } from "./api.ts";
import { DaemonSecret, Launcher, routes } from "./daemon.ts";
import { DevServer } from "./profiles.ts";

const secret = "the-daemon-secret";
const token = "the-runtime-token";

/** What the fake runtime holds: the profiler endpoint of a dev server, as `Control` in runtime-core answers it. */
interface Runtime {
  recording: { configuration: string; boot: boolean } | null;
  sampler: { periodMillis: number } | null;
  /** Every request it got, as `METHOD path`. */
  readonly requests: Array<string>;
  /** The token it expects. */
  token: string;
  bundles: Record<string, string>;
  /** Routes (`METHOD path`) that answer 500. */
  failing: Array<string>;
}

const encodeStatus = (value: ProfileStatus) => Effect.runSync(Schema.encodeEffect(Schema.fromJsonString(ProfileStatus))(value));

const status = (runtime: Runtime) =>
  encodeStatus({
    recording: runtime.recording === null ? null : { configuration: runtime.recording.configuration, since: "2026-12-08T03:00:00Z", maxAgeSeconds: 600, maxSize: 67108864, boot: runtime.recording.boot },
    sampler: runtime.sampler === null ? null : { since: "2026-12-08T03:00:00Z", periodMillis: runtime.sampler.periodMillis },
    bundles: runtime.bundles,
    cpuClockResolutionNanos: 1000,
  });

const jfr = new Uint8Array([70, 76, 82, 0, 1, 2, 3]);
const cpuprofile = `{"nodes":[{"id":1,"callFrame":{"functionName":"(root)","scriptId":"0","url":"","lineNumber":-1,"columnNumber":-1},"hitCount":0,"children":[]}],"samples":[],"timeDeltas":[]}`;

/** The fake runtime, listening on a port of its own until the scope closes. */
const fakeRuntime = (runtime: Runtime) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: (request) => {
          const url = new URL(request.url);
          runtime.requests.push(`${request.method} ${url.pathname}`);
          if (request.headers.get("authorization") !== `Bearer ${runtime.token}`) return new Response("The token is missing or wrong.", { status: 401 });
          const route = `${request.method} ${url.pathname}`;
          if (runtime.failing.includes(route)) return new Response("It broke", { status: 500 });
          switch (route) {
            case "GET /profile": return new Response(status(runtime));
            case "POST /profile/recording":
              if (runtime.recording !== null) return new Response("A recording runs", { status: 409 });
              runtime.recording = { configuration: url.searchParams.get("settings") ?? "default", boot: false };
              return new Response(status(runtime));
            case "POST /profile/sampler":
              if (runtime.sampler !== null) return new Response("The sampler runs", { status: 409 });
              runtime.sampler = { periodMillis: Number(url.searchParams.get("period")) };
              return new Response(status(runtime));
            case "POST /profile/recording/snapshot": return new Response(jfr);
            case "POST /profile/sampler/snapshot": return new Response(cpuprofile);
            case "DELETE /profile/recording":
              runtime.recording = null;
              return new Response(jfr);
            case "DELETE /profile/sampler":
              runtime.sampler = null;
              return new Response(cpuprofile);
            default: return new Response("No such route", { status: 404 });
          }
        },
      })
    ),
    (server) => Effect.promise(() => server.stop(true)),
  );

const noLauncher = Layer.succeed(Launcher, Launcher.of({ directory: (name) => Effect.succeed(name), launch: () => Effect.die("no client here") }));

const withSecret = (value: string) => HttpApiClient.make(Api, { transformClient: HttpClient.mapRequest(HttpClientRequest.setHeader(secretHeader, value)) });

/** Runs `f` against the daemon over real HTTP, with a fake runtime behind it (or none, with `runtime` undefined). */
const run = <A, E>(
  options: { readonly runtime?: Partial<Runtime> | undefined },
  f: (api: HttpApiClient.ForApi<typeof Api>, runtime: Runtime, root: string) => Effect.Effect<A, E, HttpClient.HttpClient | FileSystem.FileSystem>,
) =>
  Effect.runPromise(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped();
    const runtime: Runtime = { recording: null, sampler: null, requests: [], token, bundles: { game: "abc12345" }, failing: [], ...options.runtime };
    const server = options.runtime === undefined ? undefined : yield* fakeRuntime(runtime);
    const devServer = Layer.succeed(DevServer, DevServer.of({
      control: Effect.succeed(server === undefined ? Option.none() : Option.some({ url: `http://127.0.0.1:${server.port}`, token: Redacted.make(token) })),
      profiles: `${root}/profiles`,
    }));
    const secrets = Layer.succeed(DaemonSecret, DaemonSecret.of({ secret: Redacted.make(secret), file: `${root}/daemon.secret` }));
    const daemon = HttpRouter.serve(routes.pipe(Layer.provide(noLauncher), Layer.provide(secrets), Layer.provide(devServer), Layer.provide(FetchHttpClient.layer)), { disableLogger: true, disableListenLog: true }).pipe(
      Layer.provideMerge(BunHttpServer.layerTest),
    );
    return yield* Effect.flatMap(withSecret(secret), (api) => f(api, runtime, root)).pipe(
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test is the entry point; the daemon's layer needs the directory and runtime it made above.
      Effect.provide(daemon),
    );
  }).pipe(Effect.scoped, Effect.provide([BunServices.layer, FetchHttpClient.layer])));

describe("the daemon's profiler", () => {
  test("answers only a request with the daemon's secret", () =>
    run({ runtime: {} }, () =>
      Effect.gen(function* () {
        const without = yield* HttpApiClient.make(Api);
        const refused = yield* without.profiles.status().pipe(Effect.flip);
        expect(refused._tag).toBe("ProfileNeedsSecret");
        const wrong = yield* withSecret("the-daemon-secreT");
        const guessed = yield* wrong.profiles.start({ payload: {} }).pipe(Effect.flip);
        expect(guessed._tag).toBe("ProfileNeedsSecret");
        const listed = yield* without.profiles.list().pipe(Effect.flip);
        expect(listed._tag).toBe("ProfileNeedsSecret");
      })));

  test("a stop whose recording fails keeps the sampler's samples, which the server dropped", () =>
    run({ runtime: { recording: { configuration: "default", boot: false }, sampler: { periodMillis: 10 }, failing: ["DELETE /profile/recording"] } }, (api, runtime) =>
      Effect.gen(function* () {
        const failed = yield* api.profiles.stop().pipe(Effect.flip);
        expect(failed._tag).toBe("ProfilerRefused");
        expect(runtime.sampler).toBeNull();
        const [saved] = yield* api.profiles.list();
        expect(Array.map(saved?.files ?? [], ({ name }) => name)).toEqual(["bundles.json", "js.cpuprofile"]);
      })));

  test("a start whose sampler is refused does not leave the recording it started", () =>
    run({ runtime: { sampler: { periodMillis: 10 } } }, (api, runtime) =>
      Effect.gen(function* () {
        const refused = yield* api.profiles.start({ payload: {} }).pipe(Effect.flip);
        expect(refused._tag).toBe("ProfilerRefused");
        expect(runtime.recording).toBeNull();
        // A recording that ran before is not this call's to stop.
        runtime.recording = { configuration: "default", boot: true };
        yield* api.profiles.start({ payload: {} }).pipe(Effect.flip);
        expect(runtime.recording).not.toBeNull();
      })));

  test("says there is no dev server where the runtime never wrote a token", () =>
    run({}, (api) =>
      Effect.gen(function* () {
        const none = yield* api.profiles.status().pipe(Effect.flip);
        expect(none._tag).toBe("NoDevServer");
        expect(none._tag === "NoDevServer" && none.reason).toContain("no dev server of this slot has started");
      })));

  test("says so too where the runtime refuses the token, a server that started again", () =>
    run({ runtime: { token: "another" } }, (api) =>
      Effect.gen(function* () {
        const stale = yield* api.profiles.status().pipe(Effect.flip);
        expect(stale._tag === "NoDevServer" && stale.reason).toContain("refused the token");
      })));

  test("starts the recording and the sampler, and a stop saves what they gave as a profile", () =>
    run({ runtime: {} }, (api, runtime, root) =>
      Effect.gen(function* () {
        const started = yield* api.profiles.start({ payload: { settings: "profile", periodMillis: 5 } });
        expect(started.recording?.configuration).toBe("profile");
        expect(started.sampler?.periodMillis).toBe(5);
        // The sampler runs once.
        const again = yield* api.profiles.start({ payload: {} }).pipe(Effect.flip);
        expect(again._tag).toBe("ProfilerRefused");

        const saved = yield* api.profiles.stop();
        expect(saved.id).toMatch(/^\d{8}-\d{6}$/);
        expect(saved.directory).toBe(`${root}/profiles/${saved.id}`);
        expect(saved.bundles).toEqual({ game: "abc12345" });
        expect(Array.map(saved.files, ({ name, bytes }) => [name, bytes])).toEqual([["bundles.json", 31], ["js.cpuprofile", cpuprofile.length], ["recording.jfr", jfr.length]]);
        expect(runtime.recording).toBeNull();
        expect(runtime.sampler).toBeNull();

        const file = yield* api.profiles.file({ params: { id: saved.id, file: "recording.jfr" } });
        expect([...file]).toEqual([...jfr]);
        const listed = yield* api.profiles.list();
        expect(Array.map(listed, ({ id }) => id)).toEqual([saved.id]);
        const got = yield* api.profiles.get({ params: { id: saved.id } });
        expect(got).toEqual(saved);
        const missing = yield* api.profiles.get({ params: { id: "20000101-000000" } }).pipe(Effect.flip);
        expect(missing._tag).toBe("ProfileNotFound");
        const gone = yield* api.profiles.file({ params: { id: saved.id, file: "js.cpuprofile" } });
        expect(new TextDecoder().decode(gone)).toBe(cpuprofile);
      })));

  test("leaves the ring the server started running, and starts no second recording beside it", () =>
    run({ runtime: { recording: { configuration: "default", boot: true } } }, (api, runtime) =>
      Effect.gen(function* () {
        const started = yield* api.profiles.start({ payload: { js: false } });
        expect(started.recording?.boot).toBe(true);
        expect(runtime.requests).not.toContain("POST /profile/recording");
        const saved = yield* api.profiles.stop();
        expect(Array.map(saved.files, ({ name }) => name)).toEqual(["bundles.json", "recording.jfr"]);
        expect(runtime.recording).not.toBeNull();
        expect(runtime.requests).not.toContain("DELETE /profile/recording");
      })));

  test("snapshots the ring and the sampler without stopping either, and says when nothing records", () =>
    run({ runtime: {} }, (api, runtime) =>
      Effect.gen(function* () {
        const idle = yield* api.profiles.snapshot().pipe(Effect.flip);
        expect(idle._tag).toBe("ProfilerRefused");
        const none = yield* api.profiles.stop().pipe(Effect.flip);
        expect(none._tag).toBe("ProfilerRefused");
        yield* api.profiles.start({ payload: {} });
        const saved = yield* api.profiles.snapshot();
        expect(Array.map(saved.files, ({ name }) => name)).toEqual(["bundles.json", "js.cpuprofile", "recording.jfr"]);
        expect(runtime.recording).not.toBeNull();
        expect(runtime.sampler).not.toBeNull();
        // Two profiles never share an id, in the same second or not.
        const second = yield* api.profiles.snapshot();
        expect(second.id).not.toBe(saved.id);
      })));
});
