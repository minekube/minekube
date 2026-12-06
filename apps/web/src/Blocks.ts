import { Assets, Atlas, Environment, Gallery, Mesh, Renderer } from "@minekube/view";
import { Array, Cause, Effect, Queue, Schema, Stream, String } from "effect";
import { FetchHttpClient } from "effect/http";
import { Mount, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

// Every block of a Minecraft version, drawn in the browser from Mojang's own client JAR, to check
// the look against the client. Open /blocks, or /blocks?version=26.3&camera=x,y,z,yaw,pitch.

const Status = UiSchema.TaggedEnum({
  Loading: { step: Schema.String },
  Ready: { version: Schema.String, blocks: Schema.Finite, quads: Schema.Finite, seconds: Schema.Finite },
  Failed: { message: Schema.String },
});
type Status = typeof Status.Type;

const ShowBlocks = Mount.makeStream("ShowBlocks", { args: { version: Schema.String } }, (canvas: HTMLCanvasElement, { version }) =>
  Stream.callback<Status>((queue) => {
    const say = (status: Status) => Effect.sync(() => Queue.offerUnsafe(queue, status));
    return Effect.gen(function* () {
      const started = performance.now();
      yield* say(Status.Loading({ step: "Reading the client JAR from Mojang" }));
      const assets = yield* Assets.load(version === "latest" ? undefined : version);
      yield* say(Status.Loading({ step: "Preparing textures" }));
      const sprites = yield* Gallery.sprites(assets);
      const atlas = Atlas.stitch(sprites);
      yield* say(Status.Loading({ step: "Baking models" }));
      const environment = Environment.noon;
      const { blocks } = yield* Gallery.layout(assets, environment.shades);
      const placed = { origin: [0, 0, 0] as const, layers: Mesh.build(atlas, blocks) };
      yield* say(Status.Ready({
        version: assets.version,
        blocks: blocks.length,
        quads: placed.layers.SOLID.quads + placed.layers.CUTOUT.quads + placed.layers.TRANSLUCENT.quads,
        seconds: Math.round((performance.now() - started) / 100) / 10,
      }));
      // Above the first rows, looking across the field, unless the URL names a camera.
      const [x = -6, y = 10, z = -6, yaw = -45, pitch = 30] = Array.map(Array.filter(String.split(new URLSearchParams(location.search).get("camera") ?? "", ","), (part) => part !== ""), Number);
      const camera = { x, y, z, yaw, pitch };
      return yield* Renderer.run(canvas, { atlas, meshes: () => [placed], environment: () => environment, eye: camera });
    }).pipe(
      Effect.catchCause((cause) => say(Status.Failed({ message: Cause.pretty(cause) }))),
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the canvas mount is this view's entry point: its stream runs when the element mounts.
      Effect.provide(FetchHttpClient.layer),
    );
  }));

// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Effect UI component, `(h, options) => Child`, whose signature effect/ui defines.
export const Blocks = Html.component({
  name: "Blocks",
  model: Status,
  message: Status,
}).make({
  init: () => Status.Loading({ step: "Starting" }),
  update: {
    Loading: (_, status) => status,
    Ready: (_, status) => status,
    Failed: (_, status) => status,
  },
  view: (h, status) =>
    h.main.class("blocks").children(
      h.canvas.class("view").onMount(ShowBlocks({ version: new URLSearchParams(location.search).get("version") ?? "latest" })),
      h.div.class("status").children(
        status._tag === "Loading" ? `${status.step}…`
          : status._tag === "Ready" ? `Minecraft ${status.version}: ${status.blocks} blocks, ${status.quads} faces, ready in ${status.seconds} s. Click to look around, WASD to fly, space and shift for up and down, the wheel for speed.`
          : status.message,
      ),
    ),
});
