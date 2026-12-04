import { expect, test } from "bun:test";
import { Effect } from "effect";
import { planEvent } from "./game";
import { sign } from "./sign";
import { survival } from "./survival";

const player = "Player";
const command = { _tag: "command.invoked", player, args: ["survival", "settings"] } as const;
const compass = { key: "sg.settings", value: '{"countdown":10,"lootSeconds":30}' };
const spawn = { world: "world", x: 0, y: 64, z: 0 };

test("the command opens the compass menu with the most recently selected settings", () =>
  Effect.runPromise(Effect.gen(function* () {
    const change = yield* planEvent(survival, {
      _tag: "ui.menuSelected", player, spawn, key: "sg.loot",
      value: '{"countdown":10,"lootSeconds":20}', selectionId: "selection",
    });
    const bindings = change.actions.flatMap((action) => action._tag === "inventory.bindItem"
      ? [{ key: action.key, value: action.value }]
      : []);
    expect(bindings).toContainEqual(compass);

    const withCompass = yield* planEvent(survival, { _tag: "inventory.itemUsed", player, spawn, ...compass });
    const withCommand = yield* planEvent(survival, { ...command, mode: "adventure", bindings });
    expect(withCommand.actions).toEqual(withCompass.actions.map((action) => action._tag === "ui.menu"
      ? { ...action, guard: { mode: "adventure", binding: compass } }
      : action));
    expect(withCommand.actions[0]).toMatchObject({
      _tag: "ui.menu",
      value: compass.value,
      entries: [
        { label: "Countdown: 10s" },
        { label: "Loot time: 30s" },
        { label: "Start game" },
      ],
    });
  })));

test("the command cannot open a menu outside Survival's configured lobby", () =>
  Effect.runPromise(Effect.gen(function* () {
    for (const [mode, bindings] of [
      ["spectator", [compass]],
      ["survival", [compass]],
      ["adventure", []],
      ["adventure", [{ ...compass, value: "invalid" }]],
    ] as const) {
      const plan = yield* planEvent(survival, { ...command, mode, bindings });
      expect(plan.actions.map(({ _tag }) => _tag)).toEqual(["chat.send"]);
    }

    const unknown = yield* planEvent(survival, { ...command, args: ["survival", "unknown"], mode: "adventure", bindings: [compass] });
    expect(unknown.actions).toEqual([{ _tag: "chat.send", player, text: "Usage: /game survival settings" }]);
    const signPlan = yield* planEvent(sign, { ...command, mode: "adventure", bindings: [compass] });
    expect(signPlan.actions.map(({ _tag }) => _tag)).toEqual(["chat.send"]);
  })));
