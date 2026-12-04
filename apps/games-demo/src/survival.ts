import { Effect, Schema } from "effect";
import { Component, UiSchema } from "effect/ui";
import type { GameHandlers } from "./game";
import { Action, BlockPosition } from "./generated-contract";

const WAVES = [2, 3, 4];
const CHESTS = [
  { x: -2, items: [["iron_sword", 1], ["shield", 1]] },
  { x: 0, items: [["iron_chestplate", 1], ["iron_boots", 1]] },
  { x: 2, items: [["cooked_beef", 8], ["golden_apple", 2]] },
] as const;
const GOLD = 0xffc857;
const AQUA = 0x54f3df;
const RED = 0xff655c;
const SETTINGS_KEY = "sg.settings";

const Settings = Schema.Struct({
  countdown: Schema.Literals([3, 5, 10]),
  lootSeconds: Schema.Literals([12, 20, 30]),
});
type Settings = typeof Settings.Type;
const SettingsValue = Schema.fromJsonString(Settings);
const defaults: Settings = { countdown: 5, lootSeconds: 20 };

const RoundCheckpoint = Schema.Struct({
  player: Schema.String,
  spawn: BlockPosition,
  phase: Schema.Literals(["setup", "countdown", "loot", "wave"]),
  remaining: Schema.Int,
  wave: Schema.Int,
  settings: Schema.optionalKey(Settings),
});
const Timer = Schema.fromJsonString(RoundCheckpoint);
type Timer = typeof Timer.Type;

const point = (spawn: BlockPosition, x: number, z: number) => ({
  ...spawn, x: spawn.x + x, z: spawn.z + z,
});
const timerKey = (player: string) => `sg.${player}`;
const groupKey = (player: string, wave: number) => `${timerKey(player)}.${wave}`;
const title = (player: string, heading: string, subtitle: string, color = GOLD): Action =>
  ({ _tag: "ui.title", player, title: heading, subtitle, color });
const chat = (player: string, text: string): Action => ({ _tag: "chat.send", player, text });

const later = (timer: Timer, ticks = 20): Action => ({
  _tag: "timer.schedule",
  key: timerKey(timer.player),
  value: Schema.encodeSync(Timer)(timer),
  ticks,
});

const cleanup = (player: string, world: string): Action[] => [
  { _tag: "timer.cancel", key: timerKey(player) },
  ...WAVES.map((_, wave): Action => ({ _tag: "entity.clear", world, group: groupKey(player, wave + 1) })),
];

const start = (player: string, spawn: BlockPosition, settings: Settings): Action[] => [
  ...cleanup(player, spawn.world),
  { _tag: "player.reset", player, mode: "survival" },
  later({ player, spawn, phase: "setup", wave: 1, remaining: settings.countdown, settings }, 20),
];

function tools(player: string, settings: Settings): Action[] {
  const value = Schema.encodeSync(SettingsValue)(settings);
  return [
    { _tag: "inventory.bindItem", player, slot: 0, item: "minecraft:emerald", label: "Start game", key: "sg.start", value },
    { _tag: "inventory.bindItem", player, slot: 4, item: "minecraft:compass", label: "Game settings", key: SETTINGS_KEY, value },
  ];
}

function lobby(player: string, spawn: BlockPosition): Action[] {
  return [
    ...cleanup(player, spawn.world),
    { _tag: "player.reset", player, mode: "adventure" },
    ...tools(player, defaults),
    title(player, "SURVIVAL GAMES", "Emerald: Start · Compass: Settings", AQUA),
    title(player, "SURVIVAL GAMES", "Emerald: start   |   Compass: settings", AQUA),
    chat(player, "Right-click the emerald to play or the compass to change game settings."),
  ];
}

function settingsMenu(player: string, settings: Settings, selectionId?: string): Extract<Action, { _tag: "ui.menu" }> {
  return {
    _tag: "ui.menu",
    player,
    title: "Survival Games / Settings",
    rows: 3,
    ...(selectionId === undefined ? {} : { selectionId }),
    value: Schema.encodeSync(SettingsValue)(settings),
    entries: [
      { slot: 11, item: "minecraft:clock", label: `Countdown: ${settings.countdown}s`, key: "sg.countdown" },
      { slot: 13, item: "minecraft:chest", label: `Loot time: ${settings.lootSeconds}s`, key: "sg.loot" },
      { slot: 15, item: "minecraft:emerald", label: "Start game", key: "sg.start" },
    ],
  };
}

function select(player: string, spawn: BlockPosition, key: string, value: string, selectionId?: string): Action[] {
  const decoded = Schema.decodeUnknownOption(SettingsValue)(value);
  if (decoded._tag === "None") return [];
  const settings = decoded.value;
  switch (key) {
    case "sg.start":
      return start(player, spawn, settings);
    case SETTINGS_KEY:
      return [settingsMenu(player, settings)];
    case "sg.countdown": {
      const countdown = settings.countdown === 3 ? 5 : settings.countdown === 5 ? 10 : 3;
      const updated = { ...settings, countdown } satisfies Settings;
      return [...tools(player, updated), settingsMenu(player, updated, selectionId)];
    }
    case "sg.loot": {
      const lootSeconds = settings.lootSeconds === 12 ? 20 : settings.lootSeconds === 20 ? 30 : 12;
      const updated = { ...settings, lootSeconds } satisfies Settings;
      return [...tools(player, updated), settingsMenu(player, updated, selectionId)];
    }
    default:
      return [];
  }
}

function loot(player: string, spawn: BlockPosition, settings: Settings): Action[] {
  return [
    ...CHESTS.flatMap(({ x, items }): Action[] => {
      const at = point(spawn, x, 0);
      return [
        { _tag: "block.set", at, block: "minecraft:chest" },
        ...items.map(([item, amount], index): Action =>
          ({ _tag: "container.setSlot", at, item: `minecraft:${item}`, amount, slot: 11 + index * 2 })),
      ];
    }),
    title(player, "GET EQUIPPED", `${settings.lootSeconds} seconds. Open the center chests!`, AQUA),
    chat(player, "Take the sword and shield, equip your armor, then survive three zombie waves."),
  ];
}

function wave(player: string, spawn: BlockPosition, number: number): Action[] {
  const count = WAVES[number - 1];
  if (count === undefined) return [];
  return [
    title(player, `WAVE ${number} / ${WAVES.length}`, `${count} zombies are coming`, RED),
    ...Array.from({ length: count }, (_, index): Action => {
      const angle = (2 * Math.PI * index) / count;
      return {
        _tag: "entity.spawn",
        type: "minecraft:zombie",
        group: groupKey(player, number),
        daylightBurn: false,
        at: point(spawn, Math.round(Math.cos(angle) * 7), Math.round(Math.sin(angle) * 7)),
      };
    }),
  ];
}

export const RoundMessage = UiSchema.TaggedEnum({ TimerElapsed: {} });
const RoundOutcome = UiSchema.TaggedEnum({ ActionsPlanned: { actions: Schema.Array(Action) } });

/** Effect UI logic driven by Paper's timer checkpoints. No renderer or I/O required. */
export const SurvivalRound = Component.define({
  name: "SurvivalRound",
  props: RoundCheckpoint,
  model: Schema.Struct({
    ...RoundCheckpoint.fields,
    phase: Schema.Literals([...RoundCheckpoint.fields.phase.literals, "combat"]),
  }),
  message: RoundMessage,
  events: RoundOutcome,
}).logic({
  init: ($) => $.props,
  update: {
    TimerElapsed: ($) => {
      const { player, spawn, phase, remaining, wave: number, settings = defaults } = $.model;
      const plan = (model: typeof $.model, actions: readonly Action[]) =>
        $.set(model).emit(RoundOutcome.ActionsPlanned({ actions }));
      const schedule = (next: Timer, actions: readonly Action[], ticks = 20) =>
        plan(next, [...actions, later(next, ticks)]);

      switch (phase) {
        case "setup":
          return schedule({ ...$.model, phase: "countdown" }, [
            { _tag: "player.teleport", player, to: { ...point(spawn, 0, 5), x: spawn.x + 0.5, z: spawn.z + 5.5, yaw: 180, pitch: 0 } },
            ...CHESTS.map(({ x }): Action => ({ _tag: "block.set", at: point(spawn, x, 0), block: "minecraft:air" })),
            title(player, "SURVIVAL GAMES", "Loot the center. Survive three waves.", AQUA),
          ], 30);
        case "countdown":
          return remaining <= 0
            ? schedule({ player, spawn, phase: "loot", remaining: settings.lootSeconds - 1, wave: 1 }, loot(player, spawn, settings))
            : schedule({ ...$.model, phase, remaining: remaining - 1 }, [
              title(player, `${remaining}`, "Supply chests opening soon"),
            ]);
        case "loot":
          if (remaining > 0) {
            return schedule({ ...$.model, phase, remaining: remaining - 1 },
              remaining <= 3 ? [title(player, `${remaining}`, "First wave incoming", RED)] : []);
          }
          return plan({ ...$.model, phase: "combat" }, wave(player, spawn, number));
        case "wave":
          return plan({ ...$.model, phase: "combat" }, wave(player, spawn, number));
        case "combat":
          return $.model;
      }
    },
  },
});

export const survival = {
  "player.joined": ({ player, spawn, online, capabilities }) => Effect.succeed(
    spawn === undefined ? [] : (online ?? 1) > 1
      ? [{ _tag: "player.reset", player, mode: "spectator" }, chat(player, "This arena is solo. You're spectating.")]
      : capabilities?.actions.includes("ui.menu") ? lobby(player, spawn) : start(player, spawn, defaults),
  ),
  "player.respawned": ({ player, spawn, capabilities }) => Effect.succeed(
    capabilities?.actions.includes("ui.menu") ? lobby(player, spawn) : start(player, spawn, defaults),
  ),
  "command.invoked": ({ player, args, mode, bindings }) => Effect.sync((): Action[] => {
    if (args.length !== 2 || args[0]?.toLowerCase() !== "survival" || args[1]?.toLowerCase() !== "settings") {
      return [chat(player, "Usage: /game survival settings")];
    }

    const binding = bindings.find(({ key }) => key === SETTINGS_KEY);
    if (mode === "adventure" && binding !== undefined) {
      const settings = Schema.decodeUnknownOption(SettingsValue)(binding.value);
      if (settings._tag === "Some") return [
        { ...settingsMenu(player, settings.value), guard: { mode, binding } },
      ];
    }

    return [chat(player, "Survival settings are only available in your lobby.")];
  }),
  "inventory.itemUsed": ({ player, spawn, key, value }) => Effect.succeed(select(player, spawn, key, value)),
  "ui.menuSelected": ({ player, spawn, key, value, selectionId }) =>
    Effect.succeed(select(player, spawn, key, value, selectionId)),
  "player.left": ({ player, world }) => Effect.succeed(cleanup(player, world)),
  "player.died": ({ player, world }) => Effect.succeed([
    ...cleanup(player, world),
    chat(player, "You didn't survive this run. Respawn to return to the lobby."),
  ]),
  "timer.elapsed": ({ key, value }) => Effect.sync(() => {
    const timer = Schema.decodeUnknownOption(Timer)(value);
    if (timer._tag === "None" || key !== timerKey(timer.value.player)) return [];
    const checkpoint = timer.value;
    const { model } = SurvivalRound.init(checkpoint);
    const next = SurvivalRound.update(model, RoundMessage.TimerElapsed(), checkpoint);
    return { model: next.model, actions: next.events.flatMap((event) => event.actions) };
  }),
  "entity.died": ({ spawn, group, remaining }) => Effect.sync((): Action[] => {
    const match = /^sg\.([a-zA-Z0-9_]{1,16})\.(\d+)$/.exec(group);
    if (!match) return [];
    const [, player, waveIndex] = match;
    const number = Number(waveIndex);
    if (number < 1 || number > WAVES.length) return [];
    if (remaining > 0) return [chat(player, `${remaining} zombie${remaining === 1 ? "" : "s"} left in wave ${number}.`)];
    if (number < WAVES.length) return [
      title(player, "WAVE CLEARED", `Wave ${number + 1} starts in five seconds`, AQUA),
      later({ player, spawn, phase: "wave", remaining: 0, wave: number + 1 }, 100),
    ];
    return [
      title(player, "VICTORY!", "You defeated all three zombie waves.", AQUA),
      chat(player, "You won Survival Games! Rejoin to play another run."),
      { _tag: "particle.dust", at: { ...spawn, y: spawn.y + 2 }, color: AQUA, count: 80, spread: 1.5 },
    ];
  }),
} satisfies GameHandlers;
