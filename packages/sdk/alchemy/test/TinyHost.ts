/**
 * A host as small as one gets, for the tests: Paper 26.3 only, at most 2 GiB. Its types are what a stack may declare
 * on it: a server for another platform or version does not compile, more memory fails the plan.
 */
import { Schema } from "effect";
import * as Host from "../src/Host.ts";

export const TinyHost = Host.make({
  name: "tiny",
  runs: { paper: "26.3" },
  run: Schema.Struct({
    platform: Schema.Literal("paper"),
    version: Schema.Literal("26.3"),
    memoryMiB: Schema.Int.check(Schema.isBetween({ minimum: 512, maximum: 2048 })),
  }),
  spec: ({ platform, version, memoryMiB }) => ({ platform, version, resources: { memoryMiB } }),
});
