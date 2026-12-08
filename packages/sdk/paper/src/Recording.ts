import { Recording } from "@minekube/runtime";

/**
 * A game's recordings: `plugins/Minekube/recordings/<game>/<start>-<revision>.ndjson` on the
 * server, written by `Paper.mount` (see `@minekube/runtime`'s `Recording`).
 */
export const { kept } = Recording;
export const hello = Recording.hello("server");
