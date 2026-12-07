/**
 * Which Minekube API a command talks to. The build says its default: a release's manifest names the API it was made
 * for and the others it knows by name (`release.ts --api`, `--named-api`), so a fork or a self-hoster builds its own;
 * a checkout knows only the local one. `--api` and MINEKUBE_API take `local`, one of those names, or a URL.
 */
import { Array, Config, Console, Effect, Option, Record, Result, Schema, String } from "effect";
import { CliError, Flag } from "effect/cli";
import { localApi } from "@minekube/vite/DevSlot";
import { EnvVar } from "./help.ts";
import { installation } from "./installation.ts";
import { Output } from "./output.ts";
import * as Project from "./project.ts";

/** Where the API a command uses came from, first to last in precedence. */
export type ApiSource = "--api" | "MINEKUBE_API" | "vite.config.ts" | "this build" | "local";

/** The API by the first that names one: the flag, MINEKUBE_API, the project's `api`, the build's default, else the local one. */
export const choose = (given: {
  readonly flag: Option.Option<string>;
  readonly env: Option.Option<string>;
  readonly project: Option.Option<string>;
  readonly build: Option.Option<string>;
}): { readonly text: string; readonly source: ApiSource } => {
  const sources: ReadonlyArray<readonly [Option.Option<string>, ApiSource]> = [
    [given.flag, "--api"],
    [given.env, "MINEKUBE_API"],
    [given.project, "vite.config.ts"],
    [given.build, "this build"],
  ];
  const found = Array.findFirst(sources, ([value]) => Option.isSome(value) && String.trim(value.value) !== "");
  return Option.match(found, {
    onNone: () => ({ text: "local", source: "local" as const }),
    onSome: ([value, source]) => ({ text: String.trim(Option.getOrElse(value, () => "")), source }),
  });
};

/** An API's URL as `mk` keeps it: no trailing slash. */
const normalized = (url: URL) => String.replace(url.href, /\/+$/, "");

/** `text` as an API's URL as `mk` keeps it, when it is an http(s) URL. */
export const apiUrl = (text: string): Option.Option<string> =>
  Option.map(Option.filter(Option.fromNullishOr(URL.parse(String.trim(text))), (url) => url.protocol === "https:" || url.protocol === "http:"), normalized);

/** `local`, a name the build knows, or an http(s) URL, as the API's URL; else why not. */
export const resolve = (given: { readonly text: string; readonly named: Record.ReadonlyRecord<string, string>; readonly local: string }): Result.Result<string, string> => {
  const text = String.trim(given.text);
  if (text === "local") return Result.succeed(given.local);
  const name = given.named[String.toLowerCase(text)];
  if (name !== undefined) return Result.succeed(name);
  const url = apiUrl(text);
  if (Option.isSome(url)) return Result.succeed(url.value);
  const names = Array.join(["local", ...Record.keys(given.named)], ", ");
  return Result.fail(`${text} names no Minekube API: give ${names}, or a URL such as https://api.example.com`);
};

/** What to say when a request to an API got no answer at all: the local one is most often not started. */
export const unreachable = (url: string) => {
  const target = URL.parse(url);
  if (target === null) return `Can't reach the Minekube API at ${url}. Check the URL and your connection.`;
  const local = target.hostname === "localhost" || target.hostname === "127.0.0.1" || target.hostname === "[::1]";
  return local
    ? `No local Minekube API runs at ${target.origin}. Start it with mk dev or mk api.`
    : `Can't reach the Minekube API at ${target.origin}. Check the URL and your connection.`;
};

class UnknownApi extends Schema.TaggedError<UnknownApi, { readonly brand: unique symbol }>()("UnknownApi", { message: Schema.String }) {}

/** The APIs this build knows: its default and the named ones of a release; none in a checkout. */
export const known = Effect.map(installation, (current) =>
  current._tag === "Release"
    ? { default: Option.fromUndefinedOr(current.manifest.api), named: current.manifest.apis ?? {} }
    : { default: Option.none<string>(), named: {} });

/** `text` as an API's URL, as `--api` and MINEKUBE_API take it. */
export const resolveApi = Effect.fn("resolveApi")(function* (text: string) {
  const { named } = yield* known;
  const local = yield* localApi;
  return yield* Result.match(resolve({ text, named, local }), {
    onFailure: (message) => Effect.fail(UnknownApi.make({ message })),
    onSuccess: Effect.succeed,
  });
});

/** Words for where an API came from, as an agent reads them. */
const told: { readonly [S in ApiSource]: string } = {
  "--api": "--api",
  MINEKUBE_API: "MINEKUBE_API",
  "vite.config.ts": "api in vite.config.ts",
  "this build": "this build's default",
  local: "the local API",
};

/**
 * The API a command uses, by `choose`, its URL. `project` is the project's `api`, or `here` for the project in this
 * directory, if any; a command of the local stack falls back to the local API, never the build's. An agent reads which
 * one first.
 */
export const commandApi = Effect.fn("commandApi")(function* (flag: Option.Option<string>, options: {
  readonly project: Option.Option<string> | "here";
  readonly fallback: "build" | "local";
}) {
  // A blank value names nothing, so the next place decides.
  const given = Option.filter((text: string) => String.trim(text) !== "");
  const fromEnv = yield* Config.option(Config.String("MINEKUBE_API"));
  const env = given(fromEnv);
  const named = given(flag);
  // The project's api only when nothing before it names one; a vite.config.ts that does not load fails the command
  // rather than send it to another API.
  const project = options.project !== "here"
    ? options.project
    : Option.isNone(named) && Option.isNone(env)
    ? yield* Project.configIfAny(".").pipe(
      Effect.mapBoth({
        onSuccess: Option.flatMapNullishOr((config) => config.api),
        onFailure: (error) => CliError.UserError.make({ cause: error.message }),
      }),
    )
    : Option.none<string>();
  const { default: build } = yield* known;
  const chosen = choose({ flag: named, env, project, build: options.fallback === "build" ? build : Option.none() });
  const url = yield* resolveApi(chosen.text);
  const output = yield* Output;
  if (output.audience === "agent") yield* Console.error(`Minekube API: ${url} (${told[chosen.source]})`);
  return url;
});

/** `--api` as the commands that manage accounts, networks and instances take it, unresolved. */
export const describedApi = (description: string) =>
  Flag.String("api").pipe(
    Flag.optional,
    Flag.withMetavar("api"),
    Flag.annotate(EnvVar, "MINEKUBE_API"),
    Flag.withDescription(description),
  );

/** A failure to name an API, as the command line's own error. */
const asCliError = Effect.mapError((error: UnknownApi | Config.ConfigError | CliError.UserError) =>
  error._tag === "UserError" ? error : CliError.UserError.make({ cause: error.message }));

/**
 * `--api` of the commands that talk to a hosted API: else MINEKUBE_API, else `api` in the vite.config.ts of this
 * directory, else the API this build was made for (the local one in a checkout).
 */
export const apiFlag = describedApi(
  "The Minekube API: local, a name this build knows such as staging, or a URL. Defaults to api in the vite.config.ts of this directory, else the API this build was made for (the local one in a checkout).",
).pipe(Flag.mapEffect((flag) => commandApi(flag, { project: "here", fallback: "build" }).pipe(asCliError)));

/** `--api` of the commands that run the local stack: the local API unless named. */
export const localApiFlag = (description: string) =>
  describedApi(description).pipe(Flag.mapEffect((flag) => commandApi(flag, { project: Option.none(), fallback: "local" }).pipe(asCliError)));
