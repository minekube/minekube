import { describe, expect, test } from "bun:test";
import { Array, Effect, Option, Schema, String } from "effect";
import { Component, Renderer, UiSchema } from "effect/ui";
import * as Host from "./Host.ts";
import * as Minecraft from "./Minecraft.ts";

// The host against a fake platform that records each flush's changes: what a view spawns, which props an update
// sends (only those that changed), what it removes, and clicks coming back as messages.

/** Worlds are plain strings here; the platform binds its own. */
const component = Component.withElements(Minecraft.vocabulary<{ readonly World: string }>());

const alex = Minecraft.PlayerId.make("36532b5e-c442-3dbb-a24c-c7e55d0f979a");
const sam = Minecraft.PlayerId.make("77bfcc1c-1831-3a3c-84d6-63015aaf34af");

const Message = UiSchema.TaggedEnum({
  Count: {},
  Moved: { x: Schema.Finite },
  Clicked: { player: Minecraft.PlayerId },
  Joined: { player: Minecraft.PlayerId },
  Left: { player: Minecraft.PlayerId },
  Shrunk: { player: Minecraft.PlayerId },
  Rename: { name: Schema.String },
  Clear: {},
  Pressed: { player: Minecraft.PlayerId },
});

const Model = Schema.Struct({
  count: Schema.Finite,
  x: Schema.Finite,
  name: Schema.String,
  players: Schema.Array(Minecraft.PlayerId),
  small: Schema.Array(Minecraft.PlayerId),
  clicks: Schema.Array(Minecraft.PlayerId),
  pressed: Schema.Array(Minecraft.PlayerId),
  shown: Schema.Boolean,
});

const Demo = component({ name: "Demo", model: Model, message: Message }).make({
  init: () => ({ count: 0, x: 0, name: "hub", players: [], small: [], clicks: [], pressed: [], shown: true }),
  update: {
    Count: ($) => $.evolve({ count: $.model.count + 1 }),
    Moved: ($, { x }) => $.evolve({ x }),
    Clicked: ($, { player }) => $.evolve({ clicks: [...$.model.clicks, player] }),
    Joined: ($, { player }) => $.evolve({ players: [...$.model.players, player] }),
    Left: ($, { player }) => $.evolve({ players: Array.filter($.model.players, (p) => p !== player) }),
    Shrunk: ($, { player }) => $.evolve({ small: [...$.model.small, player] }),
    Rename: ($, { name }) => $.evolve({ name }),
    Clear: ($) => $.evolve({ shown: false }),
    Pressed: ($, { player }) => $.evolve({ pressed: [...$.model.pressed, player] }),
  },
  view: (h, model) =>
    h.world.instance("lobby").children(
      model.shown && h.textDisplay.at(model.x, 70, 0).scale(2).billboard("center").children("Hello ", h.span.color("gold").bold().children(model.name)),
      h.blockDisplay.at(0, 64, 0).block("minecraft:stone"),
      h.interaction.at(0, 64, 0).size(1, 2).on("click", (click) => Message.Clicked({ player: click.player })),
      h.bossBar.progress(model.count / 10).color("blue").children(`count ${model.count}`),
      Array.map(model.players, (player) =>
        h.viewer.player(player).scale(model.small.includes(player) ? 0.25 : 1).key(player).children(
          h.actionBar(`hello ${String.slice(player, 0, 4)}`),
          h.dialog.heading("Log in").children(
            "Your code: ",
            h.span.bold().children("ABCD"),
            h.button.copy("ABCD").children("Copy"),
            h.button.on("click", (submit) => Message.Pressed({ player: submit.player })).children("Next"),
            h.button.exit().children("Done"),
          ),
        )
      ),
    ),
});

/** Mounts the demo on a host whose flushes go to `flushes`, then runs `steps` with its root and the host. */
const run = <A, E>(steps: (root: Renderer.Root<typeof Model.Type, typeof Message.Type, {}>, scene: Host.Scene, flushes: Host.Op[][]) => Effect.Effect<A, E>) => {
  const flushes: Host.Op[][] = [];
  const scene = Host.make((ops) => flushes.push([...ops]));
  return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const root = yield* Renderer.mount(Demo, {}, scene.container);
    yield* settle;
    return yield* steps(root, scene, flushes);
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- each test is an entry point: the demo, mounted on its own host.
  }).pipe(Effect.provide(Renderer.layer(scene.host)))));
};

/** Lets the renderer flush what was sent. */
const settle = Effect.sleep("5 millis");

const send = (root: { readonly send: (message: typeof Message.Type) => void }, message: typeof Message.Type) =>
  Effect.andThen(Effect.sync(() => root.send(message)), settle);

const tags = (ops: ReadonlyArray<Host.Op>) => Array.map(ops, (op) => `${op._tag} ${op.tag}`);

const lobby = { world: "lobby", viewer: undefined };

describe("Minecraft host", () => {
  test("spawns each thing once, in its world, with its props and its text folded in", () =>
    run((_root, _scene, flushes) =>
      Effect.sync(() => {
        expect(flushes.length).toBe(1);
        const [first] = flushes;
        expect(tags(first ?? [])).toEqual(["Spawn textDisplay", "Spawn blockDisplay", "Spawn interaction", "Spawn bossBar"]);
        expect(first?.[0]).toMatchObject({
          scope: lobby,
          props: {
            position: { x: 0, y: 70, z: 0 },
            transform: { ...Minecraft.untransformed, scale: { x: 2, y: 2, z: 2 } },
            billboard: "center",
            text: ["Hello ", { style: { color: "gold", bold: true }, children: ["hub"] }],
          },
        });
        expect(first?.[3]).toMatchObject({ props: { progress: 0, color: "blue", text: ["count 0"] } });
      })));

  test("sends only the props that changed, and nothing when nothing did", () =>
    run((root, _scene, flushes) =>
      Effect.gen(function* () {
        yield* send(root, Message.Moved({ x: 3 }));
        expect(flushes[1]).toEqual([{ _tag: "Update", id: expect.any(Number), tag: "textDisplay", props: { position: { x: 3, y: 70, z: 0 } } }]);
        yield* send(root, Message.Count());
        expect(flushes[2]).toEqual([{ _tag: "Update", id: expect.any(Number), tag: "bossBar", props: { progress: 0.1, text: ["count 1"] } }]);
        yield* send(root, Message.Moved({ x: 3 }));
        expect(flushes.length).toBe(3);
        yield* send(root, Message.Rename({ name: "station" }));
        expect(flushes[3]).toEqual([{
          _tag: "Update",
          id: expect.any(Number),
          tag: "textDisplay",
          props: { text: ["Hello ", { style: { color: "gold", bold: true }, children: ["station"] }] },
        }]);
      })));

  test("removes a thing when the view drops it", () =>
    run((root, _scene, flushes) =>
      Effect.gen(function* () {
        const spawned = flushes[0]?.[0];
        yield* send(root, Message.Clear());
        expect(flushes[1]).toEqual([{ _tag: "Despawn", id: spawned?.id ?? -1, tag: "textDisplay" }]);
      })));

  test("gives each player their own things, and their size", () =>
    run((root, _scene, flushes) =>
      Effect.gen(function* () {
        yield* send(root, Message.Joined({ player: alex }));
        const joined = flushes[1] ?? [];
        expect(tags(joined)).toEqual(["Spawn viewer", "Spawn actionBar", "Spawn dialog"]);
        expect(Array.map(joined, (op) => (op._tag === "Spawn" ? op.scope : undefined))).toEqual(Array.makeBy(3, () => ({ world: "lobby", viewer: alex })));
        expect(joined[0]).toMatchObject({ props: { scale: 1 } });
        expect(joined[2]).toMatchObject({
          props: {
            title: "Log in",
            text: ["Your code: ", { style: { bold: true }, children: ["ABCD"] }],
            buttons: [
              { label: ["Copy"], action: { _tag: "Copy", text: "ABCD" }, exit: false },
              { label: ["Next"], action: { _tag: "Event" }, exit: false },
              { label: ["Done"], action: { _tag: "Close" }, exit: true },
            ],
          },
        });
        yield* send(root, Message.Joined({ player: sam }));
        yield* send(root, Message.Shrunk({ player: alex }));
        expect(flushes[3]).toEqual([{ _tag: "Update", id: joined[0]?.id ?? -1, tag: "viewer", props: { scale: 0.25 } }]);
        yield* send(root, Message.Left({ player: alex }));
        expect(tags(flushes[4] ?? [])).toEqual(["Despawn viewer", "Despawn actionBar", "Despawn dialog"]);
      })));

  test("turns clicks on an interaction and dialog buttons into messages", () =>
    run((root, scene, flushes) =>
      Effect.gen(function* () {
        const box = Option.getOrUndefined(Array.findFirst(flushes[0] ?? [], (op) => op.tag === "interaction"));
        expect(scene.fire(box?.id ?? -1, "click", { player: sam, hand: "main", attack: false })).toBe(true);
        yield* settle;
        expect(root.model()?.clicks).toEqual([sam]);

        yield* send(root, Message.Joined({ player: alex }));
        const dialog = Option.getOrUndefined(Array.findFirst(flushes[1] ?? [], (op) => op.tag === "dialog"));
        const buttons = dialog?._tag === "Spawn" ? dialog.props["buttons"] : undefined;
        const next = (yield* Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ id: Schema.Finite })))(buttons))[1];
        expect(scene.fire(next?.id ?? -1, "click", { player: alex, values: {} })).toBe(true);
        yield* settle;
        expect(root.model()?.pressed).toEqual([alex]);
        expect(scene.fire(12345, "click", { player: alex, values: {} })).toBe(false);
      })));

  test("compares plain data by value", () => {
    expect(Host.same({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] })).toBe(true);
    expect(Host.same({ a: 1 }, { a: 1, b: undefined })).toBe(false);
    expect(Host.same([1, 2], [2, 1])).toBe(false);
  });
});

const Listed = component({ name: "Listed", model: Schema.Struct({ players: Schema.Array(Minecraft.PlayerId) }), message: UiSchema.TaggedEnum({ Noop: {} }) }).make({
  init: () => ({ players: [alex, sam] }),
  update: { Noop: ($) => $ },
  view: (h, model) =>
    h.world.instance("lobby").children(
      h.picture.at(0, 70, -5).facing(0).size(3, 2).image("data:image/png;base64,AAAA"),
      h.tabList.children(
        h.header.children(h.span.color("#ff9800").children("Minekube")),
        h.footer.children("2 players here"),
        ...Array.map(model.players, (player, index) => h.listEntry.key(player).player(player).order(2 - index).children(String.slice(player, 0, 4))),
      ),
    ),
});

describe("Minecraft host: pictures and the tab list", () => {
  test("spawns a picture with its image and size, and the tab list with its header, footer and an entry per player", () => {
    const flushes: Host.Op[][] = [];
    const scene = Host.make((ops) => flushes.push([...ops]));
    return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      yield* Renderer.mount(Listed, {}, scene.container);
      yield* settle;
      const [first = []] = flushes;
      expect(tags(first)).toEqual(["Spawn picture", "Spawn tabList", "Spawn listEntry", "Spawn listEntry"]);
      expect(first[0]).toMatchObject({
        scope: lobby,
        props: { position: { x: 0, y: 70, z: -5 }, facing: { yaw: 0, pitch: 0 }, size: { columns: 3, rows: 2 }, image: "data:image/png;base64,AAAA" },
      });
      expect(first[1]).toMatchObject({ props: { header: [{ style: { color: "#ff9800" }, children: ["Minekube"] }], footer: ["2 players here"] } });
      expect(first[2]).toMatchObject({ props: { player: alex, order: 2, text: ["3653"] } });
      expect(first[3]).toMatchObject({ props: { player: sam, order: 1, text: ["77bf"] } });
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- each test is an entry point: the list, mounted on its own host.
    }).pipe(Effect.provide(Renderer.layer(scene.host)))));
  });
});
