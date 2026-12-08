/**
 * The platforms a game is written for and a server runs, each a resource of its own: `Paper`, `Minestom`, `Velocity`.
 * A platform names its version, and Paper and Velocity pin the build PaperMC's download service gives for it, so a new
 * build shows in the plan. A bundle is declared for a platform (`Bundle.paper`), and its entry's default export must be
 * that platform's (`Paper.make` gives a `Bundle<"paper">`): a game written against the Paper API does not compile for
 * Minestom. More backends are more of these resources, nothing else.
 */
import { resolve } from "@minekube/cli/platforms";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Effect, Layer } from "effect";
import { BunServices } from "@effect/platform-bun";
import type { FileSystem } from "effect";
import { FetchHttpClient, type HttpClient } from "effect/http";

export type PlatformName = "paper" | "minestom" | "velocity";

export interface PlatformProps {
  /** The version, as the platform names its releases: `26.3` for Paper, `2026.12.07a-26.3` for Minestom. */
  readonly version: string;
  /** A build of the version; the newest stable one without it (Paper and Velocity). */
  readonly build?: number;
}

export interface PlatformAttributes<P extends PlatformName> {
  readonly platform: P;
  readonly version: string;
  /** The build it runs; none for Minestom, whose releases have none. */
  readonly build: string | undefined;
}

export interface Paper extends Resource<"Minekube.Paper", PlatformProps, PlatformAttributes<"paper">> {}
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource: a stack calls it with its id and props.
export const Paper = Resource<Paper>("Minekube.Paper");

export interface Velocity extends Resource<"Minekube.Velocity", PlatformProps, PlatformAttributes<"velocity">> {}
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource: a stack calls it with its id and props.
export const Velocity = Resource<Velocity>("Minekube.Velocity");

export interface Minestom extends Resource<"Minekube.Minestom", PlatformProps, PlatformAttributes<"minestom">> {}
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource: a stack calls it with its id and props.
export const Minestom = Resource<Minestom>("Minekube.Minestom");

/** Pins a PaperMC project's version to a build, from PaperMC's download service. */
const pinner = <P extends "paper" | "velocity">(platform: P) =>
  Effect.map(Effect.context<HttpClient.HttpClient | FileSystem.FileSystem>(), (context) => (props: PlatformProps) =>
    resolve(platform, { version: props.version, ...(props.build === undefined ? {} : { build: props.build }) }, []).pipe(
      Effect.provideContext(context),
      Effect.map(({ version, build }): PlatformAttributes<P> => ({ platform, version, build })),
    ));

export const PaperProvider = Provider.effect(Paper, Effect.gen(function* () {
  const pin = yield* pinner("paper");
  return { stables: ["platform"], reconcile: ({ news }) => pin(news), delete: () => Effect.void };
}));

export const VelocityProvider = Provider.effect(Velocity, Effect.gen(function* () {
  const pin = yield* pinner("velocity");
  return { stables: ["platform"], reconcile: ({ news }) => pin(news), delete: () => Effect.void };
}));

export const MinestomProvider = Provider.effect(Minestom, Effect.succeed({
  stables: ["platform"],
  reconcile: ({ news }: { readonly news: PlatformProps }) => Effect.succeed({ platform: "minestom" as const, version: news.version, build: undefined }),
  delete: () => Effect.void,
}));

export const providers = Layer.mergeAll(PaperProvider, VelocityProvider, MinestomProvider).pipe(Layer.provide(Layer.mergeAll(FetchHttpClient.layer, BunServices.layer)));
