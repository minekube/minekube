/**
 * How far a deploy (or a rollback) is, as typed events of the deploy core (`deployProject` and `rollbackProject` in
 * `deploy.ts`): `mk deploy` prints each as a line, and `mk dev`'s full-screen view shows them in its deploy panel, so
 * neither reads the other's text.
 */
import { Array, Schema } from "effect";

/** An instance the target picks, as the rollout sees it: it runs the version, swaps it in, or sleeps until a login. */
export const RolloutInstance = Schema.Struct({
  name: Schema.String,
  state: Schema.Literals(["runs", "swapping", "sleeping"]),
});
export type RolloutInstance = typeof RolloutInstance.Type;

/**
 * One step of a deploy to `target`: the build (`built`), the version uploaded and assigned (`deployed`), or the one
 * the target goes back to (`rolledBack`), each server swapping it in (`rollout`), every one done or asleep (`done`),
 * or why it stopped (`failed`). `text` is the step as a line; the fields are what a view draws instead.
 */
export const DeployProgress = Schema.TaggedStruct("DeployProgress", {
  target: Schema.String,
  step: Schema.Literals(["built", "deployed", "rolledBack", "rollout", "done", "failed"]),
  text: Schema.String,
  /** How long the step took, where it says. */
  millis: Schema.optionalKey(Schema.Int),
  /** The version deployed or rolled back to, its first 12 characters. */
  version: Schema.optionalKey(Schema.String),
  /** Where players join the target's network. */
  joins: Schema.optionalKey(Schema.String),
  instances: Schema.optionalKey(Schema.Array(RolloutInstance)),
});
export type DeployProgress = typeof DeployProgress.Type;

/** The rollout in a line: each instance by its state, as `lobby-1 runs it · lobby-2 swapping`. */
export const rolloutLine = (instances: ReadonlyArray<RolloutInstance>) =>
  instances.length === 0
    ? "No server the target picks runs yet: each gets it when it starts"
    : Array.join(Array.map(instances, ({ name, state }) => `${name} ${state === "runs" ? "runs it" : state === "swapping" ? "swapping it in" : "sleeps, gets it when a login wakes it"}`), " · ");
