/**
 * What the profiler of a running dev server promises, for the runtime e2e tests of the platforms that have one (Paper
 * and Minestom): checked on the slot's dev server through its loopback endpoint, with the token `mk server` left. A
 * helper of tests, which `bun test` runs in `runtime.e2e.ts` of each.
 */
import { expect } from "bun:test";
import { Array, Effect, Option, Record, Redacted, Schema, String } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { devServer, DevServer } from "./profiles.ts";

const Status = Schema.fromJsonString(Schema.Struct({
  recording: Schema.NullOr(Schema.Struct({ configuration: Schema.String, boot: Schema.Boolean })),
  sampler: Schema.NullOr(Schema.Struct({ periodMillis: Schema.Int })),
  bundles: Schema.Record(Schema.String, Schema.String),
  cpuClockResolutionNanos: Schema.NullOr(Schema.Finite),
}));
const CpuProfile = Schema.fromJsonString(Schema.Struct({
  nodes: Schema.Array(Schema.Struct({ callFrame: Schema.Struct({ functionName: Schema.String, url: Schema.String }), hitCount: Schema.Int })),
  samples: Schema.Array(Schema.Int),
  timeDeltas: Schema.Array(Schema.Finite),
  minekube: Schema.Struct({ bundles: Schema.Record(Schema.String, Schema.String) }),
}));

/** A request to the endpoint, with the token, or with `token` instead; the status and the body. */
const request = (method: string, path: string, options: { readonly token?: string | null; readonly headers?: Record<string, string> } = {}) =>
  Effect.gen(function* () {
    const server = yield* DevServer;
    const control = yield* server.control;
    if (Option.isNone(control)) return yield* Effect.die("The dev server left no token: mk server starts it with one");
    const client = yield* HttpClient.HttpClient;
    const token = options.token === undefined ? Redacted.value(control.value.token) : options.token;
    const http = HttpClientRequest.make(method as "GET")(`${control.value.url}${path}`).pipe(
      HttpClientRequest.setHeaders({ ...(token === null ? {} : { authorization: `Bearer ${token}` }), ...options.headers }),
    );
    const response = yield* client.execute(http);
    const bytes = yield* response.arrayBuffer;
    return { status: response.status, bytes: new Uint8Array(bytes), token: Redacted.value(control.value.token) };
  });

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

/**
 * Starts and ends a recording and the sampler on the running dev server, while `install` swaps the bundle `id` in again
 * (a new revision is evaluated, which is JS the sampler sees), and checks the runtime's promises: only the token opens the
 * endpoint; the status names the bundle's revision; the sampler's profile has frames of the bundle's file; the recording
 * is a JFR file that holds neither the token nor the environment it came in.
 */
export const profilerPromises = <E1, R1, E2, R2>({ id, install, revision }: {
  readonly id: string;
  /** Installs the bundle (a new revision of it) on the dev server. */
  readonly install: Effect.Effect<unknown, E1, R1>;
  /** The revision of the bundle the dev server runs now. */
  readonly revision: Effect.Effect<string, E2, R2>;
}) =>
  Effect.gen(function* () {
    const none = yield* request("GET", "/profile", { token: null });
    expect(none.status).toBe(401);
    const wrong = yield* request("GET", "/profile", { token: String.repeat(43)("x") });
    expect(wrong.status).toBe(401);
    const page = yield* request("GET", "/profile", { headers: { origin: "https://evil.example" } });
    expect(page.status).toBe(403);

    const idle = yield* request("GET", "/profile");
    expect(idle.status).toBe(200);
    const before = yield* Schema.decodeEffect(Status)(text(idle.bytes));
    expect(before.sampler).toBeNull();
    const running = yield* revision;
    expect(before.bundles[id]).toBe(running);

    // The ring, unless the server started it already (mk server --profile); the sampler, whose events the swap makes.
    if (before.recording === null) expect((yield* request("POST", "/profile/recording")).status).toBe(200);
    expect((yield* request("POST", "/profile/sampler?period=1")).status).toBe(200);
    expect((yield* request("POST", "/profile/sampler?period=1")).status).toBe(409);
    yield* install;
    // A revision is evaluated on the loader thread and swapped in on the bundle thread: wait for it.
    yield* Effect.sleep("3 seconds");

    const profile = yield* request("DELETE", "/profile/sampler");
    expect(profile.status).toBe(200);
    const sampled = yield* Schema.decodeEffect(CpuProfile)(text(profile.bytes));
    expect(sampled.samples.length).toBe(sampled.timeDeltas.length);
    expect(Array.some(sampled.nodes, ({ callFrame }) => callFrame.url === `${id}.js`)).toBe(true);
    expect(Record.keys(sampled.minekube.bundles)).toContain(id);

    const snapshot = yield* request("POST", "/profile/recording/snapshot");
    expect(snapshot.status).toBe(200);
    expect(String.slice(0, 3)(text(snapshot.bytes))).toBe("FLR");
    // No token, and no environment variable of the server (JFR's own settings would carry them).
    expect(text(snapshot.bytes)).not.toContain(snapshot.token);
    expect(text(snapshot.bytes)).not.toContain("MINEKUBE_CONTROL_TOKEN_FILE");
    expect(text(snapshot.bytes)).not.toContain("MINEKUBE_HOME");
    // Left as it was found: a ring the server started stays.
    if (before.recording === null) {
      const stopped = yield* request("DELETE", "/profile/recording");
      expect(String.slice(0, 3)(text(stopped.bytes))).toBe("FLR");
    }
    const after = yield* request("GET", "/profile");
    const state = yield* Schema.decodeEffect(Status)(text(after.bytes));
    expect(state.sampler).toBeNull();
    expect(state.recording === null).toBe(before.recording === null);
  }).pipe(Effect.provide([devServer, FetchHttpClient.layer]));
