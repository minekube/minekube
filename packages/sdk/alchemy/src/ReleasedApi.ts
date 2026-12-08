/**
 * The Minekube API this package was released for: a release of Minekube writes it into this package's `package.json`
 * as `minekube.api` (`apps/cli/stamp.ts`), from the API its CLI's manifest names, so the stacks and `mk` default to
 * the same one. In a checkout there is none, and the default is the API on this machine.
 */
import { Config, Effect, Option, Schema } from "effect";
import packageJson from "../package.json" with { type: "json" };
import { localApi } from "./DevSlot.ts";

const Released = Schema.Struct({ minekube: Schema.optional(Schema.Struct({ api: Schema.optional(Schema.String) })) });

/** The API a release was made for, from `minekube.api` in a package.json. */
export const releasedApi = (manifest: unknown): Option.Option<string> =>
  Option.flatMapNullishOr(Schema.decodeUnknownOption(Released)(manifest), (released) => released.minekube?.api);

/** The Minekube release this package is, which the runtimes of that release run bundles built against it: its version, as every SDK package of a release has it. */
export const releaseVersion: string = packageJson.version;

/** The API this package was released for; none in a checkout. */
export const builtForApi = releasedApi(packageJson);

/** The Minekube API of a project that names none: the one this package was released for, else the one on this machine. */
export const defaultApi: Effect.Effect<string, Config.ConfigError> = Option.match(builtForApi, { onNone: () => localApi, onSome: Effect.succeed });
