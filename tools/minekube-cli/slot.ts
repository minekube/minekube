import type { Config } from "@minekube/vite/Config";
import { devAddresses, devSlotSet, inSlot } from "@minekube/vite/DevSlot";
import { Effect, FileSystem, Option, Path, String } from "effect";
import { Flag } from "effect/cli";
import { dual } from "effect/Function";

/** `--slot`, on the commands that run or reach the dev setup. */
export const slotFlag = Flag.Int("slot").pipe(Flag.optional, Flag.withDescription(
  "The dev slot: every dev port moves by 100 per slot. Or MINEKUBE_DEV_SLOT, or dev.slot in vite.config.ts.",
));

/**
 * Runs `effect` in the dev slot a command is given: `--slot`, else MINEKUBE_DEV_SLOT, else `dev.slot` of the project
 * here, else slot 0.
 */
export const inChosenSlot: {
  (slot: Option.Option<number>, project: Option.Option<Config>): <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  <A, E, R>(effect: Effect.Effect<A, E, R>, slot: Option.Option<number>, project: Option.Option<Config>): Effect.Effect<A, E, R>;
} = dual(3, <A, E, R>(effect: Effect.Effect<A, E, R>, slot: Option.Option<number>, project: Option.Option<Config>): Effect.Effect<A, E, R> =>
  Effect.gen(function* () {
    const set = yield* Effect.orDie(devSlotSet);
    const chosen = Option.isSome(slot) ? slot : set ? Option.none() : Option.flatMapNullishOr(project, (config) => config.dev?.slot);
    return yield* Option.match(chosen, { onNone: () => effect, onSome: (n) => inSlot(effect, n) });
  }));

/**
 * A project's `.mcp.json` with its `effect-ui` server at the devtools of the slot whose devtools listen on `port`:
 * `mk init` and `mk dev` keep it there, so an agent reads the dev server it works with. Other servers stay as they are.
 */
export const mcpAtDevtools = (port: number) =>
  String.replace(/("effect-ui"\s*:\s*\{[^}]*"url"\s*:\s*")http:\/\/127\.0\.0\.1:\d+\/mcp"/u, `$1http://127.0.0.1:${port}/mcp"`);

/** Points the `.mcp.json` of the project in `root`, if it has one, at the devtools of the current dev slot. */
export const followSlot = Effect.fn("followSlot")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(root, ".mcp.json");
  if (!(yield* fs.exists(file))) return;
  const { devtools } = yield* devAddresses;
  const text = yield* fs.readFileString(file);
  const moved = mcpAtDevtools(devtools)(text);
  if (moved !== text) yield* fs.writeFileString(file, moved);
});
