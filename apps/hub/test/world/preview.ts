// Draws a world view to PNGs without a server: `bun apps/hub/test/world/preview.ts [name]` renders the view named
// (`hall` by default, see `views` below) into `.dev/world/`, from above, isometric, and in perspective from its cameras.
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Array, Console, Effect, Record } from "effect";
import { Renderer } from "effect/ui";
import * as Host from "../../src/world/Host.ts";
import { Hall } from "./hall.ts";
import * as Preview from "./preview/Preview.ts";

const views = {
  bench: { component: Hall, cameras: [{ name: "inside", eye: [0.5, 66.6, 50.5], yaw: 180, pitch: 5 }] },
} as const satisfies Record<string, { readonly component: typeof Hall; readonly cameras: ReadonlyArray<Preview.View> }>;

const name = process.argv[2] ?? "bench";

const program = Effect.gen(function* () {
  const view = name in views ? views[name as keyof typeof views] : undefined;
  if (view === undefined) return yield* Console.error(`No view ${name}; there are ${Array.join(Record.keys(views), ", ")}`);
  const world = Host.make(() => {});
  yield* Renderer.mount(view.component, {}, world.container).pipe(Effect.provide(Renderer.layer(world.host)));
  yield* Effect.sleep("1 millis");
  const sections = new Map(Array.flatMap(Array.fromIterable(world.sections()), (key) => {
    const blocks = world.section(key);
    return blocks === undefined ? [] : [[key, blocks] as const];
  }));
  const written = yield* Preview.render(sections, { out: `${import.meta.dir}/../../../../.dev/world`, name, views: view.cameras });
  for (const file of written) yield* Console.log(file);
});

program.pipe(Effect.scoped, Effect.provide(BunServices.layer), BunRuntime.runMain);
