/**
 * Acme's host contract: what Acme's Cloud Games host runs and what a server on it may ask for. Acme publishes this
 * module as a package of its own (say `@acme/minekube-host`), as Minekube publishes its host's
 * (`@minekube/minekube-host`); its customers' stacks write `host: AcmeHost` and are typed by it. Acme allows what
 * Minekube's host does not: more memory, and Paper plugins from Modrinth.
 */
import * as Minekube from "@minekube/alchemy";
import { Schema } from "effect";

export const AcmeHost = Minekube.Host.make({
  name: "acme",
  runs: { paper: "26.3" },
  run: Schema.Struct({
    platform: Schema.Literal("paper"),
    version: Schema.String,
    memoryMiB: Schema.Int.check(Schema.isBetween({ minimum: 1024, maximum: 8192 })),
    // Plugins by their Modrinth project and version, each checked against its published hash.
    plugins: Schema.optional(Schema.Array(Schema.Struct({ modrinth: Schema.String, version: Schema.String }))),
  }),
  spec: (run) => ({ kind: "minecraft/v1", run }),
});
