// Draws a world view to PNGs without a server: `bun apps/hub/test/world/preview.ts [name]` renders the view named
// (`bench` by default, see `views` below) into `.dev/world/`, from above, isometric, and in perspective from its cameras.
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Array, Console, Effect, Record, type Scope } from "effect";
import { Renderer } from "effect/ui";
import * as Host from "../../src/world/Host.ts";
import * as Hall from "../../src/world/hall/Hall.ts";
import { Hall as BenchHall } from "./hall.ts";
import * as Preview from "./preview/Preview.ts";

/** A world host with a view mounted on it, once it has committed. */
const mounted = (mount: (world: Host.WorldHost) => Effect.Effect<unknown, never, Scope.Scope>) =>
  Effect.gen(function* () {
    const world = Host.make(() => {});
    yield* mount(world);
    yield* Effect.sleep("1 millis");
    return world;
  });

const eye = (x: number, y: number, z: number) => [x, y + 1.62, z] as const;

const views: Record<string, { readonly mount: ReturnType<typeof mounted>; readonly cameras: ReadonlyArray<Preview.View> }> = {
  bench: { mount: mounted((world) => Renderer.mount(BenchHall, {}, world.container).pipe(Effect.provide(Renderer.layer(world.host)))), cameras: [{ name: "inside", eye: [0.5, 66.6, 50.5], yaw: 180, pitch: 5 }] },
  hall: {
    mount: mounted((world) => Renderer.mount(Hall.Hall, {}, world.container).pipe(Effect.provide(Renderer.layer(world.host)))),
    cameras: [
      { name: "arrival", eye: eye(Hall.spawn.x, Hall.spawn.y, Hall.spawn.z), yaw: 180, pitch: -8 },
      { name: "platform", eye: eye(15.5, Hall.ground + 1, -20.5), yaw: 150, pitch: -12 },
      { name: "end", eye: eye(0.5, Hall.ground + 1, -70.5), yaw: 180, pitch: -22 },
      { name: "back", eye: eye(0.5, Hall.ground + 1, -60.5), yaw: 0, pitch: -10 },
    ],
  },
};

const name = process.argv[2] ?? "bench";

const program = Effect.gen(function* () {
  const view = views[name];
  if (view === undefined) return yield* Console.error(`No view ${name}; there are ${Array.join(Record.keys(views), ", ")}`);
  const world = yield* view.mount;
  const sections = new Map(Array.flatMap(Array.fromIterable(world.sections()), (key) => {
    const blocks = world.section(key);
    return blocks === undefined ? [] : [[key, blocks] as const];
  }));
  const written = yield* Preview.render(sections, { out: `${import.meta.dir}/../../../../.dev/world`, name, views: view.cameras });
  for (const file of written) yield* Console.log(file);
});

program.pipe(Effect.scoped, Effect.provide(BunServices.layer), BunRuntime.runMain);
