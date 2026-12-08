// The world stream carries what the client knows: the test places blocks high in the air on the
// dev server, a real client running the camera bundle (`camera/camera.ts`) stands next to them, and
// the stream, read through the daemon like a browser reads it, must show them with the faces the
// client hides between neighbors, its light and tints, and follow a block placed afterwards. Run
// with `bun run test:e2e`; needs the dev server and Java 25.
import { BunServices } from "@effect/platform-bun";
import { defaultServer } from "@minekube/cli/dev";
import { rcon } from "@minekube/cli/rcon";
import { readProperties } from "@minekube/cli/server";
import { expect, test } from "bun:test";
import { Array, Effect, Layer, Option, Queue, Schedule, Schema, Stream, String } from "effect";
import * as World from "../src/World.ts";
import { client, daemon } from "./client.ts";

const y = 300, z = 20;
const blocks = [[0, "stone"], [1, "stone"], [3, "glass"], [4, "glass"], [6, "grass_block"], [8, "glowstone"]] as const;
const down = 0, up = 1, west = 4, east = 5;

/** Where block `x` sits in its section's arrays. */
const index = (x: number, by = y) => ((by & 15) * 16 + (z & 15)) * 16 + (x & 15);

test("the world stream shows the client's blocks, faces, light and tints, and follows changes", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const server = yield* defaultServer;
    const properties = yield* readProperties(server);
    const send = (line: string) => rcon({ host: "127.0.0.1", port: Number(properties.get("rcon.port")), password: properties.get("rcon.password") ?? "" }, line);
    const { api } = yield* client("Stream", "camera/camera.ts");
    yield* send("list").pipe(Effect.filterOrFail((list) => String.includes(list, "Stream")), Effect.retry({ times: 240, schedule: Schedule.spaced("1 second") }));
    yield* send("gamemode spectator Stream");
    yield* send(`tp Stream 4.5 ${y + 2} ${z - 4}.5 0 20`);
    const place = (x: number, at: number, block: string) =>
      Effect.gen(function* () {
        yield* Effect.addFinalizer(() => Effect.ignore(send(`setblock ${x} ${at} ${z} minecraft:air`)));
        const reply = yield* send(`setblock ${x} ${at} ${z} minecraft:${block}`);
        if (!String.includes(reply, "Changed")) return yield* Effect.die(new Error(`${block}: ${reply}`));
      });
    for (const [x, block] of blocks) yield* place(x, y, block);

    // Every frame through the daemon, decoded, into a queue the checks below take from.
    const decode = Schema.decodeUnknownEffect(World.FrameJson);
    const stream = Stream.unwrap(api.clients.world({ params: { name: "Stream" } })).pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.mapEffect((line) => decode(line).pipe(Effect.orDie)),
    );
    const frames = yield* Queue.unbounded<World.Frame, Stream.Error<typeof stream>>();
    yield* stream.pipe(
      Stream.runForEach((frame) => Queue.offer(frames, frame)),
      Effect.catchCause((cause) => Queue.failCause(frames, cause)),
      Effect.forkScoped,
    );
    const states: Array<World.StateFacts> = [];
    let hello: typeof World.Hello.Type | undefined;
    /** The next section frame of the section holding the blocks that `ok` accepts. */
    const section = (ok: (section: World.Section) => boolean) =>
      Effect.gen(function* () {
        while (true) {
          const frame = yield* Queue.take(frames);
          if (frame._tag === "Hello") hello = frame;
          if (frame._tag === "States") states.push(...frame.states);
          if (frame._tag === "Section" && frame.x === 0 && frame.y === y >> 4 && frame.z === z >> 4 && ok(frame)) return frame;
        }
      }).pipe(Effect.timeout("3 minutes"));
    const name = (section: World.Section, at: number) => states[World.at(section.blocks, at, 2)]?.state ?? "";
    const placed = (section: World.Section) => Array.every(blocks, ([x, block]) => String.startsWith(name(section, index(x)), `Block{minecraft:${block}}`));

    // The client places the blocks, then works out their light: wait for both.
    const lit = (section: World.Section) => (World.at(section.light, index(9)) & 15) === 14;
    const first = yield* section((section) => placed(section) && lit(section));
    expect(hello?.dimension).toBe("minecraft:overworld");
    const faces = (x: number, section = first) => World.at(section.faces, index(x));
    const has = (mask: number, direction: number) => (mask >> direction & 1) === 1;
    // Stone hides the face it shares with stone, glass the one it shares with glass; a face toward air shows.
    expect([has(faces(0), east), has(faces(0), west), has(faces(1), west), has(faces(1), east)]).toEqual([false, true, false, true]);
    expect([has(faces(3), east), has(faces(4), west), has(faces(3), up)]).toEqual([false, false, true]);
    // Full sky light above the blocks; glowstone gives block light 15 next to itself.
    expect(World.at(first.light, index(0, y + 1)) >> 4).toBe(15);
    expect(World.at(first.light, index(9)) & 15).toBe(14);
    const glowstone = Option.getOrUndefined(Array.findFirst(states, (facts) => facts.state === "Block{minecraft:glowstone}"));
    expect(glowstone?.lightEmission).toBe(15);
    // Grass takes its color from the biome, as the client works it out.
    const tint = Option.getOrUndefined(Array.findFirst(first.tints, ([at]) => at === index(6)));
    expect(tint?.length).toBeGreaterThan(1);

    // A block placed on the stone: the stream sends the section again, without the stone's top face.
    yield* place(0, y + 1, "stone");
    const after = yield* section((section) => name(section, index(0, y + 1)) === "Block{minecraft:stone}");
    expect(has(World.at(after.faces, index(0)), up)).toBe(false);
    expect(has(World.at(after.faces, index(0)), down)).toBe(true);
  })).pipe(Effect.provide(daemon.pipe(Layer.provideMerge(BunServices.layer))))), 360_000);
