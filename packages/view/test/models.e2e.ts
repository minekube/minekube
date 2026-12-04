// The browser bakes block models like the client: a real 26.3 client (the oracle bundle in
// `oracle/blocks.ts`) writes its own baked quads for every block state, and each is compared with
// what `@minekube/view` bakes from the same JAR. After a Minecraft update this test names every
// state that bakes differently. Run with `bun run test:e2e`; needs the dev server and Java 25.
import { BunHttpServer, BunServices } from "@effect/platform-bun";
import { Api } from "@minekube/cli/api";
import * as Daemon from "@minekube/cli/daemon";
import { buildBundle } from "@minekube/cli/dev";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Layer, Path, Schedule } from "effect";
import { Digest } from "effect/crypto";
import { FetchHttpClient, HttpRouter } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import * as BlockState from "../src/BlockState.ts";
import * as Model from "../src/Model.ts";
import { loadAssets } from "./jar.ts";

interface OracleQuad {
  readonly positions: ReadonlyArray<number>;
  readonly uvs: ReadonlyArray<number>;
  readonly direction: string;
  readonly sprite: string;
  readonly tintIndex: number;
  readonly shade: string | null;
  readonly lightEmission: number;
  readonly layer: string;
}
interface OracleState {
  readonly block: string;
  readonly properties: BlockState.Properties;
  readonly parts: ReadonlyArray<{ readonly ambientOcclusion: boolean; readonly faces: Readonly<Record<string, ReadonlyArray<OracleQuad>>> }>;
}

const daemon = HttpRouter.serve(Daemon.layer().pipe(Layer.provide([FetchHttpClient.layer, Digest.layerWebCrypto])), { disableLogger: true, disableListenLog: true }).pipe(
  Layer.provideMerge(BunHttpServer.layerTest),
);

/** The client's quads for every block state, from the oracle bundle in a fresh client. */
const oracle = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const project = path.resolve(import.meta.dir, "..");
  const bundle = yield* buildBundle(project, path.join(project, "test/oracle/blocks.ts"), "@minekube/client/prelude");
  const api = yield* HttpApiClient.make(Api);
  const client = yield* api.clients.create({ payload: { name: "Oracle", server: "localhost:25569", bundles: { "view-oracle": bundle } } });
  const file = path.join(client.directory, "minekube/oracle/blocks.ndjson");
  yield* fs.remove(file, { force: true });
  yield* Effect.gen(function* () {
    const { state, message } = yield* api.clients.get({ params: { name: "Oracle" } });
    if (state === "exited" || state === "failed") return yield* Effect.die(new Error(`the client ${state}: ${message}`));
    if (!(yield* fs.exists(file))) return yield* Effect.fail("not written yet");
  }).pipe(Effect.retry(Schedule.spaced("1 second")), Effect.timeout("4 minutes"), Effect.ensuring(Effect.ignore(api.clients.remove({ params: { name: "Oracle" } }))));
  return (yield* fs.readFileString(file)).split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as OracleState);
});

const close = (a: ReadonlyArray<number>, b: ArrayLike<number>, tolerance: number) =>
  a.length === b.length && a.every((value, index) => Math.abs(value - b[index]!) <= tolerance);

/** Why `ours` differs from the client's quads of one side, or undefined when they match. */
const differs = (theirs: ReadonlyArray<OracleQuad>, ours: ReadonlyArray<Model.Quad>): string | undefined => {
  if (theirs.length !== ours.length) return `${ours.length} quads, the client has ${theirs.length}`;
  for (let index = 0; index < theirs.length; index++) {
    const t = theirs[index]!, o = ours[index]!;
    const shade = o.shade === o.direction ? null : o.shade;
    const checks: Array<[string, boolean]> = [
      ["positions", close(t.positions, o.positions, 1e-4)],
      ["uvs", close(t.uvs, o.uvs, 1e-4)],
      ["direction", t.direction === o.direction],
      ["sprite", t.sprite === o.material.sprite],
      ["tintIndex", t.tintIndex === o.tintIndex],
      ["shade", t.shade === shade || t.shade === o.shade],
      ["lightEmission", t.lightEmission === o.lightEmission],
    ];
    const failed = checks.filter(([, ok]) => !ok).map(([name]) => name);
    if (failed.length > 0) {
      return `quad ${index} differs in ${failed.join(", ")}: client ${JSON.stringify(t)}, ours ${JSON.stringify({ ...o, positions: [...o.positions], uvs: [...o.uvs] })}`;
    }
  }
  return undefined;
};

test("every block state bakes into the same quads as in the client", () =>
  Effect.runPromise(Effect.gen(function* () {
    const states = yield* oracle;
    const { assets } = yield* loadAssets;
    const cache = new Map<string, Model.BakedModel>();
    const bake = (variant: BlockState.Variant) => {
      const key = `${variant.model} ${variant.x} ${variant.y} ${variant.z} ${variant.uvlock}`;
      let baked = cache.get(key);
      if (baked === undefined) cache.set(key, baked = Model.bake(Model.resolve(assets.models, variant.model), variant));
      return baked;
    };
    const mismatches: Array<string> = [];
    let compared = 0;
    for (const state of states) {
      const definition = assets.blockstates.get(state.block);
      if (definition === undefined) continue; // drawn by code (air, chests, signs' text): no block model
      compared++;
      const label = `${state.block}[${Object.entries(state.properties).map(([k, v]) => `${k}=${v}`).join(",")}]`;
      const parts = BlockState.parts(definition, state.properties);
      if (parts.length !== state.parts.length) {
        mismatches.push(`${label}: ${parts.length} parts, the client has ${state.parts.length}`);
        continue;
      }
      parts.forEach((part, index) => {
        const theirs = state.parts[index]!;
        // A weighted part: the client picked one variant; one of ours must match it.
        const reasons = part.map((variant) => {
          const baked = bake(variant);
          if (baked.ambientOcclusion !== theirs.ambientOcclusion) return "ambient occlusion differs";
          for (const side of ["none", ...Model.directions]) {
            const reason = differs(theirs.faces[side] ?? [], baked.quads.filter((quad) => (quad.cullface ?? "none") === side));
            if (reason !== undefined) return `${side}: ${reason}`;
          }
          return undefined;
        });
        if (!reasons.includes(undefined)) mismatches.push(`${label} part ${index} (${part.map((v) => v.model).join(" | ")}): ${reasons[0]}`);
      });
    }
    console.log(`compared ${compared} of ${states.length} block states with the client, ${mismatches.length} differ`);
    const kinds = new Map<string, number>();
    for (const mismatch of mismatches) {
      const kind = mismatch.replace(/^[a-z_]+\[[^\]]*\] /, "").replace(/: client .*$/, "").replace(/\(.*?\)/, "");
      kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
    }
    for (const [kind, count] of [...kinds].sort((a, b) => b[1] - a[1]).slice(0, 15)) console.log(`${count}x ${kind}`);
    expect(mismatches.slice(0, 20)).toEqual([]);
    expect(compared).toBeGreaterThan(20_000);
  }).pipe(Effect.provide(daemon), Effect.provide(BunServices.layer))), 360_000);
