// Draws a world view to PNGs without a server: `bun apps/networks/hub/test/world/preview.ts [name]` renders the view named
// (`bench` by default, see `views` below) into `.dev/world/`, from above, isometric, and in perspective from its cameras,
// at the size of the client's screenshots (`screenshots.ts`): an 854 by 480 window at a scale of 2.
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Array, Console, Effect, Record, type Scope } from "effect";
import { Renderer } from "effect/ui";
import * as Departures from "../../src/departures.ts";
import * as Hall from "../../src/Hall.ts";
import * as Board from "../../src/kit/Board.ts";
import * as SceneHost from "../../src/scene/Host.ts";
import * as Host from "../../src/world/Host.ts";
import * as Place from "../../src/world/Place.ts";
import { cameras } from "./cameras.ts";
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

const views: Record<string, { readonly mount: ReturnType<typeof mounted>; readonly cameras: ReadonlyArray<Preview.View> }> = {
  bench: { mount: mounted((world) => Renderer.mount(BenchHall, {}, world.container).pipe(Effect.provide(Renderer.layer(world.host)))), cameras: [{ name: "inside", eye: [0.5, 66.6, 50.5], yaw: 180, pitch: 5 }] },
  hall: {
    // A place: its blocks drawn here, its displays (board, wordmark, clock hands) only in a client.
    mount: mounted((world) => {
      const scene = SceneHost.make(() => {});
      const place = Place.host({ renderer: world.host, container: world.container }, { renderer: scene.host, container: scene.container }, "preview");
      const time = "17:40 UTC";
      return Renderer.mount(Hall.Hall, { board: Board.start(Departures.rows({ time, arrived: undefined })), time }, place.container).pipe(
        Effect.provide(Renderer.layer(place.host)),
      );
    }),
    cameras,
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
  const written = yield* Preview.render(sections, { out: `${import.meta.dir}/../../../../../.dev/world`, name, views: view.cameras, width: 1708, height: 960 });
  for (const file of written) yield* Console.log(file);
});

program.pipe(Effect.scoped, Effect.provide(BunServices.layer), BunRuntime.runMain);
