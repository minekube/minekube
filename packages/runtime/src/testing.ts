import { Effect, Schema, String } from "effect";
import { type Component, MessageLog } from "effect/ui";
import { Story } from "effect/ui/testing";

const Frames = Schema.Array(Schema.fromJsonString(MessageLog.Wire));

/**
 * Decodes a recording (one Wire frame per line, as `Recording` writes it on a server or client) and
 * checks every frame against the Wire Schema. Pass the frames to `Story.fromLog` to replay it.
 */
export const decodeRecording = (text: string) => Schema.decodeEffect(Frames)(String.split(String.trim(text), "\n"));

/** Any component a Story can drive: a game's rules, `Component.define(...).logic(...)`. */
type Storied = Parameters<typeof Story.make>[0];

/**
 * Where a story starts: the component's props, required when it has any, and the Model to start from instead of what
 * `init` returns. Starting from a Model drops what `init` issued, as `Story.given` does.
 */
export type Start<C extends Storied> =
  & { readonly model?: Component.Model<C> | undefined }
  & ({} extends Component.Props<C> ? { readonly props?: Component.Props<C> | undefined } : { readonly props: Component.Props<C> });

/** A story's steps, on the cursor of `Story.make`, whose steps run as they are called. */
type Steps<C extends Storied> = (story: Story.Steps<C>) => unknown;

/**
 * Runs a Story of `component` to its end check: every step as `Story.make`'s, and once `steps` returned, the check
 * that nothing is left pending or unacknowledged, which `Story.start` does not make. So a Command issued by the last
 * message (an announcement, a broadcast) fails the test unless the story expects and resolves it. Throws on the first
 * step or check that fails, and returns the record of the last step: `story(Round, (s) => ...).model`.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- a test's whole story, from the component: there is no value to pipe into it
export function story<C extends Storied>(component: C, steps: Steps<C>): Story.Steps<C>["current"];
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- a test's whole story, from the component: there is no value to pipe into it
export function story<C extends Storied>(component: C, start: Start<C>, steps: Steps<C>): Story.Steps<C>["current"];
// The overloads type a story by its component; the steps run on whichever component it is.
export function story(component: Storied, ...args: readonly [Steps<Storied>] | readonly [Start<Storied>, Steps<Storied>]) {
  const [start, steps] = args.length === 1 ? [undefined, args[0]] : args;
  return Effect.runSync(Effect.scoped(Effect.gen(function* () {
    const cursor = yield* Story.make(component, start?.props ?? {});
    if (start?.model !== undefined) cursor.given(start.model);
    steps(cursor);
    return cursor.current;
  })));
}
