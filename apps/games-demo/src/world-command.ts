import { Effect, Schema } from "effect";
import type { TargetRejected, TargetUnavailable } from "./api";
import { makeAction } from "./game";
import { NativeWorldCreator, type Action, type ActionResult, type GameEvent, WorldRef } from "./generated-contract";

const createWorld = "org.bukkit.Server#createWorld(org.bukkit.WorldCreator)";
const saveWorld = "org.bukkit.World#save()";
const unloadWorld = "org.bukkit.Server#unloadWorld(org.bukkit.World,boolean)";
const playerCount = "org.bukkit.World#getPlayerCount()";
const ownedWorld = "games.worldStorage.owned";
const deleteWorld = "games.worldStorage.delete";
const flatSettings = JSON.stringify({
  biome: "minecraft:plains",
  layers: [
    { block: "minecraft:bedrock", height: 1 },
    { block: "minecraft:dirt", height: 2 },
    { block: "minecraft:grass_block", height: 1 },
  ],
  structure_overrides: ["minecraft:strongholds", "minecraft:villages"],
});

export const slowWorldActions = new Set<Action["_tag"]>([createWorld, unloadWorld, deleteWorld]);
const isName = Schema.is(NativeWorldCreator.fields.name);
const isWorldRef = Schema.is(WorldRef);
const usage = "Usage: /game world create <name> <flat|normal> or /game world delete <name>";

type Command = Extract<GameEvent, { readonly _tag: "command.invoked" }>;
type TargetError = TargetRejected | TargetUnavailable;
type Perform = (action: Action) => Effect.Effect<ActionResult, TargetError>;

export const isWorldCommand = (event: Command) => event.args[0]?.toLowerCase() === "world";

export const runWorldCommand = Effect.fn(function* (
  { player, args, admin }: Command,
  perform: Perform,
  readCapabilities: Effect.Effect<readonly string[], TargetUnavailable>,
) {
  const reply = (text: string) => perform(makeAction("chat.send", { player, text })).pipe(
    Effect.map((result) => ({ actions: [result] })),
  );
  if (admin !== true) return yield* reply("You do not have permission to manage worlds.");

  const operation = args[1]?.toLowerCase();
  const name = args[2];
  const terrain = args[3]?.toLowerCase();
  const type = terrain === "flat" ? "FLAT" : terrain === "normal" ? "NORMAL" : undefined;
  const create = operation === "create" && args.length === 4 && type !== undefined;
  if (!create && !(operation === "delete" && args.length === 3)) return yield* reply(usage);
  if (!isName(name)) return yield* reply("Use 1-32 lowercase letters, digits, underscores, or hyphens, starting with a letter or digit.");

  const message = yield* Effect.gen(function* () {
    const capabilities = yield* readCapabilities;
    const needed = create ? [createWorld, saveWorld] : [ownedWorld, playerCount, unloadWorld, deleteWorld];
    if (!needed.every((action) => capabilities.includes(action))) {
      return "World management is unavailable on this server.";
    }

    if (create) {
      const { value: world } = yield* perform(makeAction(createWorld, {
        arg0: type === "FLAT" ? { name, type, generatorSettings: flatSettings } : { name, type },
      }));
      if (!isWorldRef(world)) return `Paper did not confirm creation of '${name}'.`;
      return yield* perform(makeAction(saveWorld, { target: world })).pipe(
        Effect.map(({ affected }) => affected === 1
          ? `Created ${terrain} world '${name}'.`
          : `World '${name}' was created, but Paper did not confirm saving it.`),
        Effect.orElseSucceed(() => `World '${name}' was created, but Paper did not confirm saving it.`),
      );
    }

    const { value: world } = yield* perform(makeAction(ownedWorld, { name }));
    if (!isWorldRef(world)) return `Paper did not confirm ownership of '${name}'.`;
    const count = yield* perform(makeAction(playerCount, { target: world }));
    if (count.affected !== 0) {
      if (typeof count.value !== "number") return `Paper did not report the player count for '${name}'.`;
      if (count.value !== 0) return `World '${name}' is occupied. Move all players out before deleting it.`;
      const unloaded = yield* perform(makeAction(unloadWorld, { arg0: world, arg1: true }));
      if (unloaded.affected === 0) return `Paper refused to unload '${name}'. Its data is intact.`;
    }

    const deleted = yield* perform(makeAction(deleteWorld, { name }));
    return deleted.affected === 1 ? `Deleted world '${name}'.` : `Paper did not confirm deletion of '${name}'.`;
  }).pipe(Effect.catch(({ message }) => Effect.succeed(message)));
  return yield* reply(message);
});
