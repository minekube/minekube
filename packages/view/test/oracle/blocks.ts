import { Client, Jvm, make } from "@minekube/client";
import { Effect, Schedule } from "effect";

// The oracle for `@minekube/view`: the client's own baked block models, for every block state, as
// one JSON line each in `<game directory>/minekube/oracle/blocks.ndjson`. `models.e2e.ts` compares
// the browser's baking with it, so a Minecraft update shows exactly what changed. Runs in a client
// by `models.e2e.ts`, never by players.
const BuiltInRegistries = Java.type("net.minecraft.core.registries.BuiltInRegistries");
const Direction = Java.type("net.minecraft.core.Direction");
const Files = Java.type("java.nio.file.Files");
const List = Java.type("java.util.List");
const RandomSource = Java.type("net.minecraft.util.RandomSource");
const UVPair = Java.type("net.minecraft.client.model.geom.builders.UVPair");

const round = (value: number) => Math.round(value * 1e5) / 1e5;

export default make(Effect.gen(function* () {
  const { minecraft } = yield* Client;
  // Models exist once the first resource load is done.
  yield* Effect.sync(() => minecraft.isGameLoadFinished()).pipe(
    Effect.filterOrFail((done) => done, () => "loading"),
    Effect.retry(Schedule.spaced("500 millis")),
    Effect.orDie,
  );
  const models = minecraft.getModelManager().getBlockStateModelSet();
  const directory = minecraft.gameDirectory.toPath().resolve("minekube/oracle");
  yield* Jvm.attempt(Files, (files) => files.createDirectories(directory));
  const lines: Array<string> = [];
  const sides = [null, ...Direction.values()];
  const blocks = BuiltInRegistries.BLOCK.iterator();
  while (blocks.hasNext()) {
    const block = blocks.next();
    const name = BuiltInRegistries.BLOCK.getKey(block).getPath();
    // Guava's ImmutableList has no generated members: copied into a java.util.List.
    const states = List.copyOf<$net.minecraft.world.level.block.state.BlockState>(block.getStateDefinition().getPossibleStates() as never);
    for (let index = 0; index < states.size(); index++) {
      const state = states.get(index);
      const properties = Object.fromEntries(
        (/\[(.*)\]$/.exec(String(state.toString()))?.[1] ?? "").split(",").filter((pair) => pair !== "").map((pair) => pair.split("=", 2)),
      );
      const parts = new (Java.type("java.util.ArrayList"))();
      models.get(state).collectParts(RandomSource.create(0), parts);
      const baked = [];
      for (let p = 0; p < parts.size(); p++) {
        const part = parts.get(p);
        const faces: Record<string, Array<unknown>> = {};
        for (const side of sides) {
          const quads = part.getQuads(side);
          const list = [];
          for (let q = 0; q < quads.size(); q++) {
            const quad = quads.get(q);
            const info = quad.materialInfo();
            const sprite = info.sprite();
            const positions = [];
            const uvs = [];
            for (let v = 0; v < 4; v++) {
              const position = quad.position(v);
              positions.push(round(position.x()), round(position.y()), round(position.z()));
              const packed = quad.packedUV(v);
              uvs.push(
                round((UVPair.unpackU(packed) - sprite.getU0()) / (sprite.getU1() - sprite.getU0())),
                round((UVPair.unpackV(packed) - sprite.getV0()) / (sprite.getV1() - sprite.getV0())),
              );
            }
            list.push({
              positions,
              uvs,
              direction: quad.direction().getSerializedName(),
              sprite: String(sprite.contents().name().getPath()),
              tintIndex: info.tintIndex(),
              shade: info.shadeDirectionOverride()?.getSerializedName() ?? null,
              lightEmission: info.lightEmission(),
              layer: String(info.layer().name()),
            });
          }
          if (list.length > 0) faces[side === null ? "none" : side.getSerializedName()] = list;
        }
        baked.push({ ambientOcclusion: part.useAmbientOcclusion(), faces });
      }
      lines.push(JSON.stringify({ block: name, properties, parts: baked }));
    }
  }
  // Written aside and moved, so the test never reads half a file.
  const written = directory.resolve("blocks.ndjson");
  const temporary = directory.resolve("blocks.ndjson.tmp");
  yield* Jvm.attempt(Files, (files) => files.deleteIfExists(written));
  yield* Jvm.attempt(Files, (files) => files.writeString(temporary, `${lines.join("\n")}\n`));
  yield* Jvm.attempt(Files, (files) => files.move(temporary, written));
  yield* Effect.log(`oracle: ${lines.length} block states written`);
}));
