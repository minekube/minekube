import { Animation, Assets, Atlas, Clock, Clouds, Entities, Gallery, Particles, Renderer, Sky, Terrain, Weather, World } from "@minekube/view";
import { Cause, Effect, Queue, Schedule, Schema, Stream, String } from "effect";
import { Socket } from "effect/socket";
import { FetchHttpClient, HttpClient, type HttpClientError } from "effect/http";
import { Mount, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

// What a client sees, drawn in the browser from its world stream. /watch?client=<name> reads it from
// the local daemon (`mk daemon` runs that client with the camera bundle, `packages/sdk/view/camera`);
// /watch?stream=<id> from the relay this app is deployed with (`mk share`, `infra`). The eye follows
// the client; add &fly to fly freely instead.

const Status = UiSchema.TaggedEnum({
  Loading: { step: Schema.String },
  Watching: { client: Schema.String, version: Schema.String, sections: Schema.Finite, meshes: Schema.Finite, waiting: Schema.Finite, entities: Schema.Finite, quiet: Schema.Finite },
  Failed: { message: Schema.String },
});
type Status = typeof Status.Type;

/** Milliseconds of each frame spent meshing sections, were there no workers. */
const budget = 6;

/** The client's view, with its field of view but this canvas's shape. */
const fit = (view: Renderer.View, canvas: HTMLCanvasElement): Renderer.View => {
  const projection = Array.from(view.projection);
  projection[0] = projection[5] / (canvas.width / Math.max(1, canvas.height));
  return { ...view, projection };
};

/** Where the stream comes from: a client in the local daemon, or a stream on the relay. */
const Source = Schema.Union([
  Schema.TaggedStruct("Daemon", { client: Schema.String }),
  Schema.TaggedStruct("Relay", { stream: Schema.String }),
]);
type Source = typeof Source.Type;

/** The lines of the world stream from `source`. */
/** Errors that end the world stream. */
type LinesError = HttpClientError.HttpClientError | Socket.SocketError;

const lines = (source: Source): Stream.Stream<string, LinesError, HttpClient.HttpClient> =>
  source._tag === "Daemon"
    ? Stream.unwrap(Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient;
      return (yield* http.get(`/daemon/clients/${encodeURIComponent(source.client)}/world`)).stream;
    })).pipe(
      Stream.decodeText,
      Stream.splitLines,
    )
    : Stream.unwrap(Effect.gen(function* () {
      const url = new URL(`/streams/${encodeURIComponent(source.stream)}`, location.href);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      const reader = yield* (yield* Socket.makeWebSocket(url.href)).reader;
      return Stream.fromEffectRepeat(reader.pull).pipe(
        Stream.flatMap((messages) => Stream.fromIterable(messages)),
        Stream.map((message) => (typeof message === "string" ? message : new TextDecoder().decode(message))),
        Stream.splitLines,
      );
    })).pipe(Stream.provide(Socket.layerWebSocketConstructorGlobal));

const ShowWorld = Mount.makeStream("ShowWorld", { args: { source: Source, fly: Schema.Boolean } }, (canvas: HTMLCanvasElement, { source, fly }) =>
  Stream.callback<Status>((queue) => {
    const say = (status: Status) => Effect.sync(() => Queue.offerUnsafe(queue, status));
    return Effect.gen(function* () {
      const client = source._tag === "Daemon" ? source.client : source.stream;
      yield* say(Status.Loading({ step: `Waiting for the world of ${client}` }));
      const frames = yield* Queue.unbounded<World.Frame, LinesError>();
      const decode = Schema.decodeUnknownEffect(World.FrameJson);
      // A line this page cannot read (from a newer client, say) is skipped, not the end of the stream.
      yield* lines(source).pipe(
        Stream.runForEach((line) =>
          decode(line).pipe(
            Effect.flatMap((frame) => Queue.offer(frames, frame)),
            Effect.catch((error) => Effect.logWarning(`Skipped a line of the world stream: ${error.message}`, String.slice(line, 0, 200))),
          )),
        Effect.catchCause((cause) => Queue.failCause(frames, cause)),
        Effect.forkScoped,
      );
      // The stream starts with the version, which says which JAR to read.
      const hello = yield* Queue.take(frames);
      if (hello._tag !== "Hello") return yield* Effect.die(new Error(`The world stream began with ${hello._tag}, not Hello`));
      yield* say(Status.Loading({ step: `Reading the Minecraft ${hello.version} client JAR from Mojang` }));
      const assets = yield* Assets.load(hello.version);
      yield* say(Status.Loading({ step: "Preparing textures" }));
      const sprites = yield* Gallery.sprites(assets);
      const atlas = Atlas.stitch(sprites);
      const celestials = yield* Sky.celestials(assets);
      const cloudImage = yield* Clouds.texture(assets);
      const weatherTextures = yield* Weather.textures(assets);
      // Eye and entities move on the same clock.
      const clock = Clock.make();
      const terrain = yield* Effect.acquireRelease(
        Effect.sync(() => Terrain.make(assets, atlas, { clock, worker: () => new Worker(new URL("./Mesher.ts", import.meta.url), { type: "module" }) })),
        (terrain) => Effect.sync(terrain.close),
      );
      const animation = Animation.make();
      const entities = yield* Entities.make(assets, clock, animation);
      const particles = yield* Particles.make(assets);
      terrain.apply(hello);
      entities.apply(hello);
      particles.apply(hello);
      // The client ticks 20 times a second; a quiet stream means it is not in a world.
      let heard = performance.now();
      // The game time goes on between ticks: clouds drift with it.
      let tick: World.Tick | undefined;
      // A frame that cannot be applied is skipped: one bad frame does not stop the page.
      yield* Queue.take(frames).pipe(
        Effect.flatMap((frame) =>
          Effect.sync(() => {
            heard = performance.now();
            terrain.apply(frame);
            if (frame._tag === "Tick") tick = frame;
            entities.apply(frame, heard);
            animation.apply(frame);
            particles.apply(frame);
          }).pipe(Effect.catchDefect((error) => Effect.logWarning(`Skipped a ${frame._tag} frame`, error)))),
        Effect.forever,
        Effect.forkScoped,
      );
      yield* Effect.sync(() => {
        const { sections, meshes, waiting } = terrain.stats();
        return Status.Watching({ client, version: hello.version, sections, meshes, waiting, entities: entities.stats().entities, quiet: Math.floor((performance.now() - heard) / 1000) });
      }).pipe(Effect.flatMap(say), Effect.repeat(Schedule.spaced("1 second")), Effect.forkScoped);

      const camera = { x: 0, y: 100, z: 0, yaw: 0, pitch: 30 };
      const follow = () => {
        const view = terrain.view();
        return view === undefined ? Renderer.cameraView(camera, canvas.width / Math.max(1, canvas.height)) : fit(view, canvas);
      };
      // Flying starts where the client is, once it said so.
      let placed = false;
      return yield* Renderer.run(canvas, {
        atlas,
        meshes: () => {
          const view = terrain.view();
          if (fly && !placed && view !== undefined) {
            [camera.x, camera.y, camera.z] = view.position;
            placed = true;
          }
          terrain.mesh(fly ? [camera.x, camera.y, camera.z] : follow().position, budget);
          return terrain.meshes();
        },
        entities: (eye) => entities.batches(eye),
        environment: terrain.environment,
        celestials,
        // Clouds and weather move with the game time.
        ticks: () => {
          const time = clock.at(performance.now());
          return tick === undefined || time === undefined ? undefined : World.gameTicks(tick, time);
        },
        // Particles move through their tick on the same clock; they stand still while the game is frozen.
        particles: {
          state: particles,
          partial: (since) => {
            const time = clock.at(performance.now());
            const rate = tick?.rate ?? 1 / 50;
            return time === undefined || rate === 0 ? 1 : Math.min(1, Math.max(0, (time - since) * rate));
          },
        },
        ...(cloudImage === undefined ? {} : { clouds: cloudImage }),
        ...(weatherTextures === undefined ? {} : { weather: { textures: weatherTextures, state: terrain.weather } }),
        // Animated textures on the clock of the view and the entities.
        animations: () => {
          const time = clock.at(performance.now());
          return (sprite) => (time === undefined ? undefined : animation.at(sprite, time));
        },
        eye: fly ? camera : follow,
      });
    }).pipe(
      Effect.catchCause((cause) => say(Status.Failed({ message: Cause.pretty(cause) }))),
      Effect.scoped,
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the canvas mount is this view's entry point: its stream runs when the element mounts.
      Effect.provide(FetchHttpClient.layer),
    );
  }));

// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Effect UI component, `(h, options) => Child`, whose signature effect/ui defines.
export const Watch = Html.component({
  name: "Watch",
  model: Status,
  message: Status,
}).make({
  init: () => Status.Loading({ step: "Starting" }),
  update: {
    Loading: (_, status) => status,
    Watching: (_, status) => status,
    Failed: (_, status) => status,
  },
  view: (h, status) => {
    const search = new URLSearchParams(location.search);
    return h.main.class("blocks").children(
      h.canvas.class("view").onMount(ShowWorld({
        source: search.has("stream") ? { _tag: "Relay", stream: search.get("stream") ?? "" } : { _tag: "Daemon", client: search.get("client") ?? "Camera" },
        fly: search.has("fly"),
      })),
      h.div.class("status").children(
        status._tag === "Loading" ? `${status.step}…`
          : status._tag === "Watching" ? `${status.client} on Minecraft ${status.version}: ${status.sections} sections, ${status.meshes} drawn${status.waiting > 0 ? `, ${status.waiting} to mesh` : ""}, ${status.entities} entities.${status.quiet >= 3 ? ` Nothing from the client for ${status.quiet} s: it is not in a world.` : ""}`
          : status.message,
      ),
    );
  },
});
