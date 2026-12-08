/**
 * What `mk profile fetch` does with a `js.cpuprofile`: the runtime's frames are the bundle's file and the line and
 * column in it (`hub.js` 26447:11), which say nothing of the code the developer wrote. The source map the build wrote
 * beside the bundle (`profile.sourcemap`) maps each frame to the TypeScript, for the revision of the bundle the frames
 * are of: a map of another revision would name the wrong lines, so it is used only for the revision it belongs to.
 */
import { eachMapping, originalPositionFor, TraceMap } from "@jridgewell/trace-mapping";
import { Array, Effect, FileSystem, Option, Order, Path, Record, Schema, String } from "effect";
import { Digest } from "effect/crypto";

const CallFrame = Schema.Struct({
  functionName: Schema.String,
  scriptId: Schema.String,
  url: Schema.String,
  lineNumber: Schema.Int,
  columnNumber: Schema.Int,
});

const Node = Schema.Struct({
  id: Schema.Int,
  callFrame: CallFrame,
  hitCount: Schema.Int,
  children: Schema.Array(Schema.Int),
});

/** Chrome's `.cpuprofile`, with the runtime's own part (`minekube`: the sampler's period and the revision of each bundle). */
export const CpuProfile = Schema.Struct({
  nodes: Schema.Array(Node),
  startTime: Schema.Finite,
  endTime: Schema.Finite,
  samples: Schema.Array(Schema.Int),
  timeDeltas: Schema.Array(Schema.Finite),
  minekube: Schema.Struct({ periodMillis: Schema.Int, bundles: Schema.Record(Schema.String, Schema.String) }),
});
export type CpuProfile = typeof CpuProfile.Type;

export const CpuProfileJson = Schema.fromJsonString(CpuProfile);

/** Why the frames of a bundle keep the generated code's names. */
export interface Unmapped {
  readonly bundle: string;
  readonly revision: string;
  readonly reason: string;
}

/** Where the build leaves bundles and their maps, in a project: `mk dev` and `vite dev` in `.minekube/dev`, `vite build` in `dist`. */
export const buildDirectories = [".minekube/dev", "dist"] as const;

/** The map of the revision `revision` of `bundle` in the project `root`, or why there is none. */
const mapOf = Effect.fn("mapOf")(function* (root: string, bundle: string, revision: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const found: Array<string> = [];
  for (const directory of buildDirectories) {
    const file = path.join(root, directory, `${bundle}.js`);
    const source = yield* fs.readFile(file).pipe(Effect.option);
    if (Option.isNone(source)) continue;
    const hash = yield* digest.digestHex(Digest.sha256, source.value);
    const mine = String.slice(0, 8)(hash);
    if (mine !== revision) {
      found.push(`${directory}/${bundle}.js is revision ${mine}`);
      continue;
    }
    const map = path.join(root, directory, `${bundle}.js.map`);
    const text = yield* fs.readFileString(map).pipe(Effect.option);
    if (Option.isNone(text)) return { _tag: "NoMap" as const, directory };
    return { _tag: "Map" as const, text: text.value, file: map };
  }
  return { _tag: "None" as const, found };
});

/** The first mapping on each generated line of `map`, for a frame whose column falls before the line's first segment. */
const firstOnLines = (map: TraceMap) => {
  const first = new Map<number, { readonly source: string; readonly line: number; readonly column: number; readonly name: string | null }>();
  eachMapping(map, (mapping) => {
    if (mapping.source === null || first.has(mapping.generatedLine)) return;
    first.set(mapping.generatedLine, { source: mapping.source, line: mapping.originalLine, column: mapping.originalColumn, name: mapping.name });
  });
  return first;
};

/**
 * `profile` with the frames of each bundle whose map is in `root` mapped to the sources: their file, line and column,
 * and the name the source gives the function where the frame's own is anonymous. Frames of a bundle without a map for
 * its revision stay as they are, and `unmapped` says why.
 */
export const mapProfile = Effect.fn("mapProfile")(function* (profile: CpuProfile, root: string) {
  const path = yield* Path.Path;
  const bundles = profile.minekube.bundles;
  const unmapped: Array<Unmapped> = [];
  const maps = new Map<string, { readonly map: TraceMap; readonly file: string; readonly firsts: () => ReturnType<typeof firstOnLines> }>();
  for (const [bundle, revision] of Record.toEntries(bundles)) {
    const found = yield* mapOf(root, bundle, revision);
    if (found._tag === "Map") {
      const map = new TraceMap(found.text);
      let firsts: ReturnType<typeof firstOnLines> | undefined;
      maps.set(`${bundle}.js`, { map, file: found.file, firsts: () => (firsts ??= firstOnLines(map)) });
    } else if (found._tag === "NoMap") {
      unmapped.push({ bundle, revision, reason: `${found.directory}/${bundle}.js.map is missing: build with profile.sourcemap on (the default)` });
    } else {
      unmapped.push({
        bundle,
        revision,
        reason: found.found.length === 0
          ? `the project has no build of ${bundle} here: its frames are of revision ${revision}`
          : `its frames are of revision ${revision}, the project's build is not: ${Array.join(found.found, ", ")}; run mk dev or mk build and profile again, or build that revision`,
      });
    }
  }
  const nodes = Array.map(profile.nodes, (node) => {
    const known = maps.get(node.callFrame.url);
    if (known === undefined || node.callFrame.lineNumber < 0) return node;
    const line = node.callFrame.lineNumber + 1;
    const exact = originalPositionFor(known.map, { line, column: Math.max(node.callFrame.columnNumber, 0) });
    const original = exact.source === null ? Option.fromNullishOr(known.firsts().get(line)) : Option.some({ source: exact.source, line: exact.line, column: exact.column, name: exact.name });
    if (Option.isNone(original)) return node;
    const { source, line: originalLine, column: originalColumn, name } = original.value;
    const anonymous = node.callFrame.functionName === "" || node.callFrame.functionName === "(anonymous)";
    return {
      ...node,
      callFrame: {
        ...node.callFrame,
        functionName: anonymous && name !== null ? name : node.callFrame.functionName,
        url: `file://${path.resolve(path.dirname(known.file), source)}`,
        lineNumber: originalLine - 1,
        columnNumber: originalColumn,
      },
    };
  });
  return { profile: { ...profile, nodes }, unmapped } as const;
});

/** One function of a profile: where its time went. */
export interface Hot {
  readonly name: string;
  /** Its file and line (`src/game.ts:12`), or null for a frame of the engine's own. */
  readonly where: string | null;
  readonly samples: number;
}

/** The functions that were the innermost frame of most samples, the most first. */
export const hottest = ({ profile, ...options }: { readonly profile: CpuProfile; readonly root: string; readonly limit: number }) => {
  const total = Array.reduce(profile.nodes, 0, (sum, node) => sum + node.hitCount);
  const byFunction = new Map<string, Hot>();
  for (const node of profile.nodes) {
    if (node.hitCount === 0) continue;
    const frame = node.callFrame;
    const name = frame.functionName === "" ? "(anonymous)" : frame.functionName;
    const file = frame.url === "" ? null : String.startsWith("file://")(frame.url) ? relative(options.root, String.slice(7)(frame.url)) : frame.url;
    const where = file === null ? null : `${file}:${frame.lineNumber + 1}`;
    const key = `${name} ${where ?? ""}`;
    const current = byFunction.get(key);
    byFunction.set(key, { name, where, samples: (current?.samples ?? 0) + node.hitCount });
  }
  const sorted = Array.sort(Array.fromIterable(byFunction.values()), Order.flip(Order.mapInput(Order.Number, (hot: Hot) => hot.samples)));
  return { total, hottest: Array.take(sorted, options.limit) };
};

const relative = (root: string, file: string) => (String.startsWith(`${root}/`)(file) ? String.slice(root.length + 1)(file) : file);
