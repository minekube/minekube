/**
 * What `mk profile fetch` does with a `js.cpuprofile`: the runtime's frames are the bundle's file and the line and
 * column in it (`hub.js` 26447:11), which say nothing of the code the developer wrote. The source map the build wrote
 * beside the bundle (every build that writes files makes one) maps each frame to the TypeScript, for the revision of the bundle the frames
 * are of: a map of another revision would name the wrong lines, so it is used only for the revision it belongs to, and a
 * frame is mapped with the map of its own script's revision, since a swap during the profile leaves frames of the old one.
 */
import { eachMapping, originalPositionFor, TraceMap } from "@jridgewell/trace-mapping";
import { Array, Effect, FileSystem, Option, Order, Path, Schema, String } from "effect";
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
  minekube: Schema.Struct({
    periodMillis: Schema.Int,
    /** The revision each bundle ran when the profile was taken. */
    bundles: Schema.Record(Schema.String, Schema.String),
    /** The bundle and revision each script (`scriptId` of a frame) is of: a swap during the profile leaves frames of several revisions of one file. */
    scripts: Schema.optionalKey(Schema.Record(Schema.String, Schema.Struct({ bundle: Schema.String, revision: Schema.String }))),
  }),
});
export type CpuProfile = typeof CpuProfile.Type;

export const CpuProfileJson = Schema.fromJsonString(CpuProfile);

/** Why the frames of a bundle keep the generated code's names. */
export interface Unmapped {
  readonly bundle: string;
  readonly revision: string;
  readonly reason: string;
}

/** Where the builds leave a bundle and its map, in a project: `mk dev` (`alchemy dev`) in `.minekube/dev`, `mk deploy` in `.minekube/alchemy/<bundle>`. */
export const buildDirectories = (bundle: string) => [".minekube/dev", `.minekube/alchemy/${bundle}`] as const;

/** The map of the revision `revision` of `bundle` in the project `root`, or why there is none. */
const mapOf = Effect.fn("mapOf")(function* (root: string, bundle: string, revision: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const found: Array<string> = [];
  for (const directory of buildDirectories(bundle)) {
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

/** The bundle and revision the frame `frame` is of: its script's, else the revision its file's bundle ran when the profile was taken. */
const scriptOf = (profile: CpuProfile, frame: { readonly scriptId: string; readonly url: string }) => {
  const script = profile.minekube.scripts?.[frame.scriptId];
  if (script !== undefined) return Option.some(script);
  const bundle = String.endsWith(".js")(frame.url) ? String.slice(0, -3)(frame.url) : undefined;
  const revision = bundle === undefined ? undefined : profile.minekube.bundles[bundle];
  return bundle === undefined || revision === undefined ? Option.none() : Option.some({ bundle, revision });
};

/**
 * `profile` with each frame mapped to the sources by the map of the revision of its own script: their file, line and
 * column, and the name the source gives the function where the frame's own is anonymous. Frames of a revision without a
 * map in `root` (an older one, which a swap replaced, or a build without maps) stay as they are, and `unmapped` names
 * the bundle and revision and says why.
 */
export const mapProfile = Effect.fn("mapProfile")(function* (profile: CpuProfile, root: string) {
  const path = yield* Path.Path;
  const unmapped: Array<Unmapped> = [];
  const maps = new Map<string, { readonly map: TraceMap; readonly file: string; readonly firsts: () => ReturnType<typeof firstOnLines> }>();
  const keyOf = (script: { readonly bundle: string; readonly revision: string }) => `${script.bundle}@${script.revision}`;
  const scripts = Array.dedupeWith(
    Array.getSomes(Array.map(profile.nodes, (node) => scriptOf(profile, node.callFrame))),
    (a, b) => keyOf(a) === keyOf(b),
  );
  for (const { bundle, revision } of scripts) {
    const found = yield* mapOf(root, bundle, revision);
    if (found._tag === "Map") {
      const map = new TraceMap(found.text);
      let firsts: ReturnType<typeof firstOnLines> | undefined;
      maps.set(keyOf({ bundle, revision }), { map, file: found.file, firsts: () => (firsts ??= firstOnLines(map)) });
    } else if (found._tag === "NoMap") {
      unmapped.push({ bundle, revision, reason: `${found.directory}/${bundle}.js.map is missing: build it again with this version of Minekube` });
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
    const known = Option.flatMapNullishOr(scriptOf(profile, node.callFrame), (script) => maps.get(keyOf(script)));
    if (Option.isNone(known) || node.callFrame.lineNumber < 0) return node;
    const line = node.callFrame.lineNumber + 1;
    const exact = originalPositionFor(known.value.map, { line, column: Math.max(node.callFrame.columnNumber, 0) });
    const original = exact.source === null ? Option.fromNullishOr(known.value.firsts().get(line)) : Option.some({ source: exact.source, line: exact.line, column: exact.column, name: exact.name });
    if (Option.isNone(original)) return node;
    const { source, line: originalLine, column: originalColumn, name } = original.value;
    const anonymous = node.callFrame.functionName === "" || node.callFrame.functionName === "(anonymous)";
    return {
      ...node,
      callFrame: {
        ...node.callFrame,
        functionName: anonymous && name !== null ? name : node.callFrame.functionName,
        url: `file://${path.resolve(path.dirname(known.value.file), source)}`,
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
