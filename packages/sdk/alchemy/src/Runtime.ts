/**
 * The Minekube runtime a server runs its bundles with, as a resource: on Paper and Velocity a plugin
 * (`minekube-paper-runtime.jar`), on Minestom the server itself (`minekube-minestom-runtime.jar`). It is one file of a
 * release of Minekube, from the releases MINEKUBE_RELEASES names (GitHub's `<releases>/latest` and
 * `<releases>/download/<build>/manifest.json`, as `mk upgrade` reads them), so a fork's releases work alike.
 * `version: "latest"` follows the newest release: every plan asks, and a new one is an update. A pinned build stays.
 *
 * A release ships the runtimes and the SDKs together; its manifest's `version` is the SDKs'. A bundle runs on a
 * runtime whose version is compatible with the SDK it was built against (`compatible`), which a `Game` checks before it
 * deploys onto servers that run it.
 */
import { latestBuild } from "@minekube/cli/upgrade";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Array, Config, Effect, Layer, Option, Schema, String } from "effect";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import type { PlatformName } from "./Platform.ts";

export interface RuntimeProps {
  readonly platform: PlatformName;
  /** `latest`, or a release's build (its tag). */
  readonly version: string;
  /** The releases: MINEKUBE_RELEASES without it. */
  readonly releases?: string;
}

export interface RuntimeAttributes {
  readonly platform: PlatformName;
  /** The release's build. */
  readonly build: string;
  /** The release's version: the SDKs' it shipped with. */
  readonly version: string;
  /** The runtime's file, and its SHA-256 as the release's manifest names it. */
  readonly url: string;
  readonly sha256: string;
}

export interface Runtime extends Resource<"Minekube.Runtime", RuntimeProps, RuntimeAttributes> {}
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource: a stack calls it with its id and props.
export const Runtime = Resource<Runtime>("Minekube.Runtime");

export class RuntimeUnavailable extends Schema.TaggedError<RuntimeUnavailable, { readonly brand: unique symbol }>()("MinekubeRuntimeUnavailable", { reason: Schema.String }) {
  override get message() {
    return this.reason;
  }
}

const files: { readonly [P in PlatformName]: string } = {
  paper: "minekube-paper-runtime.jar",
  minestom: "minekube-minestom-runtime.jar",
  velocity: "minekube-velocity-runtime.jar",
};

const ReleaseManifest = Schema.Struct({
  build: Schema.String,
  version: Schema.String,
  files: Schema.Record(Schema.String, Schema.Struct({ sha256: Schema.String })),
});

/** The release `props` names, and the runtime file of its platform in it. */
export const resolveRuntime = (props: RuntimeProps) =>
  Effect.gen(function* () {
    const configured = yield* Config.option(Config.String("MINEKUBE_RELEASES")).pipe(Effect.orDie);
    const releases = props.releases ?? Option.getOrUndefined(configured);
    if (releases === undefined) return yield* RuntimeUnavailable.make({ reason: "Name the releases to take the runtime from: releases, or MINEKUBE_RELEASES (https://github.com/<owner>/<repo>/releases)" });
    const base = String.replace(/\/+$/, "")(releases);
    const build = props.version === "latest"
      ? yield* latestBuild(base).pipe(Effect.mapError((error) => RuntimeUnavailable.make({ reason: error.message })))
      : props.version;
    const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
    const manifest = yield* client.get(`${base}/download/${build}/manifest.json`).pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(ReleaseManifest)),
      Effect.mapError((error) => RuntimeUnavailable.make({ reason: `${base}/download/${build}/manifest.json: ${error.message}` })),
    );
    const file = manifest.files[files[props.platform]];
    if (file === undefined) return yield* RuntimeUnavailable.make({ reason: `Release ${build} has no ${files[props.platform]}` });
    return { platform: props.platform, build: manifest.build, version: manifest.version, url: `${base}/download/${build}/${files[props.platform]}`, sha256: file.sha256 } satisfies RuntimeAttributes;
  });

/**
 * Whether a bundle built against SDK `sdk` runs on runtime `runtime`: the same major version (the same minor while
 * the major is 0), and the runtime no older. A bundle that names no SDK version runs anywhere.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- a predicate of two versions; neither is the subject.
export const compatible = (sdk: string | undefined, runtime: string) => {
  if (sdk === undefined) return true;
  const parts = (version: string) => {
    const [major, minor, patch] = Array.map(String.split(".")(String.replace(/[-+].*$/, "")(version)), (part) => Number.parseInt(part, 10) || 0);
    return [major ?? 0, minor ?? 0, patch ?? 0] as const;
  };
  const [a0, a1, a2] = parts(sdk);
  const [b0, b1, b2] = parts(runtime);
  if (a0 !== b0 || (a0 === 0 && a1 !== b1)) return false;
  return b1 > a1 || (b1 === a1 && b2 >= a2);
};

export const RuntimeProvider = Provider.effect(Runtime, Effect.gen(function* () {
  const context = yield* Effect.context<HttpClient.HttpClient>();
  const resolve = (props: RuntimeProps) => resolveRuntime(props).pipe(Effect.provideContext(context));
  return {
    stables: ["platform"],
    // `latest` is a new release when there is one: the plan asks each time.
    diff: Effect.fn(function* ({ news, olds, output }) {
      if (!isResolved(news)) return undefined;
      if (news.platform !== olds.platform) return { action: "replace" } as const;
      const resolved = yield* resolve(news);
      return resolved.build === output?.build ? undefined : ({ action: "update" } as const);
    }),
    reconcile: ({ news }) => resolve(news),
    delete: () => Effect.void,
  };
})).pipe(Layer.provide(FetchHttpClient.layer));
