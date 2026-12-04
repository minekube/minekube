import { Recording } from "@minekube/runtime";

/**
 * A game's recordings: `plugins/MinekubeGames/recordings/<game>/<start>-<revision>.ndjson` on the
 * server, written by `Game.mount` (see `@minekube/runtime`'s `Recording`).
 */
export const { kept } = Recording;
export const hello = Recording.hello("server");
