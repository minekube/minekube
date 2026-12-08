import { describe, expect, test } from "bun:test";
import { Array, Effect, Predicate, String } from "effect";
import { Renderer } from "effect/ui";
import * as Departures from "./departures.ts";
import { ground, Hall, type Message, Model, type Props, spawn } from "./Hall.ts";
import * as Board from "./kit/Board.ts";
import * as Reveal from "./kit/Reveal.ts";
import * as SceneHost from "./scene/Host.ts";
import * as Block from "./world/Block.ts";
import * as Host from "./world/Host.ts";
import * as Place from "./world/Place.ts";
import * as World from "./world/World.ts";

// The hall on a world host and a scene host: what stands where HALL.md says, the station doors opening to a click, a
// train boarded, and the end wall's displays: the board's rows, the wordmark, the clock's hands at the time.

const alex = World.PlayerId.make("36532b5e-c442-3dbb-a24c-c7e55d0f979a");

const time = "03:00 UTC";

const run = <A>(steps: (root: Renderer.Root<typeof Model.Type, Message, typeof Props.Type>, world: Host.WorldHost, ops: ReadonlyArray<SceneHost.Op>) => Effect.Effect<A>) => {
  let commits = 0;
  const world = Host.make(() => void commits++);
  const ops: Array<SceneHost.Op> = [];
  const scene = SceneHost.make((flushed) => ops.push(...flushed));
  const place = Place.host({ renderer: world.host, container: world.container }, { renderer: scene.host, container: scene.container }, "hall");
  return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    // A board at rest on its rows: the flaps have turned.
    const rows = Departures.rows({ time, arrived: undefined });
    const board: Board.State = { from: rows, to: rows, step: Board.duration(rows, rows) };
    const root = yield* Renderer.mount(Hall, { board, time }, place.container);
    yield* Reveal.shown(() => commits + ops.length);
    return yield* steps(root, world, ops);
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- each test is an entry point: the hall, mounted on its own host.
  }).pipe(Effect.provide(Renderer.layer(place.host)))));
};

/** The plain text of a display's text: its strings and the strings in its spans. */
const plain = (text: unknown): string =>
  Predicate.isString(text)
    ? text
    : Array.isArray(text)
    ? Array.join(Array.map(text, plain), "")
    : Predicate.isObject(text) && Predicate.hasProperty(text, "children")
    ? plain(text.children)
    : "";

const at = (world: Host.WorldHost, x: number, y: number, z: number) => Block.stateOf(world.blockAt(x, y, z)).id;

describe("Hall", () => {
  test("players arrive on the middle platform under the glass vault, between the tracks", () =>
    run((_root, world) =>
      Effect.sync(() => {
        expect(at(world, Math.floor(spawn.x), ground, Math.floor(spawn.z))).not.toBe("minecraft:air");
        expect(at(world, Math.floor(spawn.x), ground + 1, Math.floor(spawn.z))).toBe("minecraft:air");
        expect(at(world, 8, ground - 1, 0)).toBe("minecraft:rail");
        expect(at(world, -8, ground - 1, 0)).toBe("minecraft:rail");
        expect(at(world, 4, ground, 0)).toBe("minecraft:sponge");
        // The platforms' lips over the track, open between them.
        expect(world.blockAt(6, ground, 0)).toBe(Block.intern(Block.of("minecraft:smooth_stone_slab", { type: "top" })));
        expect(at(world, 8, ground, 0)).toBe("minecraft:air");
        expect(at(world, 0, ground + 35, -40)).toBe("minecraft:glass");
      })));

  test("the station doors open to a click", () =>
    run((root, world) =>
      Effect.gen(function* () {
        const pane = { x: 1, y: ground + 2, z: 16 };
        expect(at(world, pane.x, pane.y, pane.z)).toBe("minecraft:glass");
        const event: World.BlockEvent = { player: alex, position: pane, face: "north", hand: "main" };
        expect(world.fire(pane.x, pane.y, pane.z, "click", event)).toBe(true);
        yield* Effect.sleep("20 millis");
        expect(root.model()?.door).toBe(true);
        expect(at(world, pane.x, pane.y, pane.z)).toBe("minecraft:air");
      })));

  test("walking into a tunnel boards its train", () =>
    run((root, world) =>
      Effect.gen(function* () {
        world.move(alex, { x: 8, y: ground + 1, z: -107 });
        yield* Effect.sleep("20 millis");
        expect(root.model()?.departures).toBe(1);
      })));

  test("a turn of the board's flaps updates the board's text, a new minute the clock's hands, and nothing else", () =>
    run((root, world, ops) =>
      Effect.gen(function* () {
        const rest = Departures.rows({ time, arrived: undefined });
        const board = Board.step(Board.retarget({ from: rest, to: rest, step: Board.duration(rest, rest) }, Departures.rows({ time, arrived: "alex" })));
        const drawn = world.stats();
        const before = ops.length;
        root.setProps({ board, time });
        yield* Effect.sleep("20 millis");
        const flap = ops.slice(before);
        expect(Array.map(flap, (op) => `${op._tag} ${op._tag === "Despawn" ? "" : op.tag}`)).toEqual(["Update textDisplay"]);
        const minute = ops.length;
        root.setProps({ board, time: "03:01 UTC" });
        yield* Effect.sleep("20 millis");
        // The minute hand moves; the hour hand moves a little too.
        expect(Array.map(ops.slice(minute), (op) => `${op._tag} ${op._tag === "Despawn" ? "" : op.tag}`)).toEqual(["Update blockDisplay", "Update blockDisplay"]);
        // No block was drawn again.
        expect(world.stats()).toBe(drawn);
      })));

  test("the end wall's displays: the board's rows, the wordmark, the clock's dial with its hands at three", () =>
    run((_root, _world, ops) =>
      Effect.sync(() => {
        const spawned = Array.filter(ops, (op) => op._tag === "Spawn");
        const texts = Array.flatMap(spawned, (op) => (op._tag === "Spawn" && op.tag === "textDisplay" ? [plain(op.props["text"])] : []));
        expect(Array.some(texts, String.includes("DEPARTURES"))).toBe(true);
        expect(Array.some(texts, (text) => text === "Minekube")).toBe(true);
        // The clock's twelve marks, its two hands, which glide, and the cap over them.
        const dial = Array.filter(spawned, (op) => op._tag === "Spawn" && op.tag === "blockDisplay");
        expect(dial.length).toBe(15);
        expect(Array.filter(dial, (op) => op._tag === "Spawn" && op.props["interpolate"] === 20).length).toBe(2);
        expect(Array.every(spawned, (op) => op._tag === "Spawn" && op.scope.world === "hall")).toBe(true);
      })));
});
