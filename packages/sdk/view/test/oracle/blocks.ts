import { Client, Jvm, MinecraftClient } from "@minekube/client";
import { Array, Effect, Record, Schedule, Schema, String } from "effect";
import { elements, instance, number } from "../../camera/jdk.ts";

// The oracle for `@minekube/view`, in `<game directory>/minekube/oracle`: `blocks.ndjson` has the
// client's own baked block models for every block state, `sprites.ndjson` what the client makes of
// every block texture (its decoded pixels, transparency, frames and mip levels, as checksums).
// `models.e2e.ts` compares the browser's work with it, so a Minecraft update shows exactly what
// changed. Runs in a client by `models.e2e.ts`, never by players.
const BuiltInRegistries = Java.type("net.minecraft.core.registries.BuiltInRegistries");
const Direction = Java.type("net.minecraft.core.Direction");
const Files = Java.type("java.nio.file.Files");
const BlockState = Java.type("net.minecraft.world.level.block.state.BlockState");
const RandomSource = Java.type("net.minecraft.util.RandomSource");
const UVPair = Java.type("net.minecraft.client.model.geom.builders.UVPair");
const AtlasIds = Java.type("net.minecraft.data.AtlasIds");
const Identifier = Java.type("net.minecraft.resources.Identifier");
const MipmapGenerator = Java.type("net.minecraft.client.renderer.texture.MipmapGenerator");
const MipmapStrategy = Java.type("net.minecraft.client.renderer.texture.MipmapStrategy");
const NativeImage = Java.type("com.mojang.blaze3d.platform.NativeImage");
const TextureMetadataSection = Java.type("net.minecraft.client.resources.metadata.texture.TextureMetadataSection");
const ArrayList = Java.type("java.util.ArrayList");

/** FNV-1a over the pixels (0xAARRGGBB), row by row; `models.e2e.ts` hashes the same way. */
const checksum = (image: $com.mojang.blaze3d.platform.NativeImage) => {
  let hash = 0x811c9dc5;
  for (let y = 0; y < image.getHeight(); y++) {
    for (let x = 0; x < image.getWidth(); x++) {
      const pixel = image.getPixel(x, y) >>> 0;
      for (let shift = 0; shift < 32; shift += 8) hash = Math.imul(hash ^ ((pixel >>> shift) & 0xff), 0x01000193) >>> 0;
    }
  }
  return hash;
};

const round = (value: number) => Math.round(value * 1e5) / 1e5;
const json = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

export default Client.make(Effect.gen(function* () {
  const { minecraft } = yield* MinecraftClient;
  // Models exist once the first resource load is done.
  yield* Effect.sync(() => minecraft.isGameLoadFinished()).pipe(
    Effect.filterOrFail((done) => done, () => "loading"),
    Effect.retry(Schedule.spaced("500 millis")),
    Effect.orDie,
  );
  const models = minecraft.getModelManager().getBlockStateModelSet();
  const directory = minecraft.gameDirectory.toPath().resolve("minekube/oracle");
  yield* Jvm.attempt(Files, (files) => files.createDirectories(directory));
  const atlas = minecraft.getAtlasManager().getAtlasOrThrow(AtlasIds.BLOCKS);
  const sprites: Array<string> = [];
  const textures = minecraft.getResourceManager().listResources("textures/block", (id: $net.minecraft.resources.Identifier) => String.endsWith(id.getPath(), ".png")).entrySet().iterator();
  while (textures.hasNext()) {
    const entry = textures.next();
    const name = String.slice(globalThis.String(entry.getKey().getPath()), "textures/".length, -".png".length);
    const contents = atlas.getSprite(Identifier.withDefaultNamespace(name)).contents();
    const section = (yield* Jvm.attempt(entry.getValue(), (resource) => resource.metadata())).getSection(TextureMetadataSection.TYPE);
    const texture = section.isPresent() ? section.get() : undefined;
    yield* Effect.scoped(Effect.gen(function* () {
      const stream = yield* Jvm.acquire(entry.getValue(), (resource) => resource.open());
      // The generated `Resource.open` names its own class where it means the `Resource` mark, so the stream's type is lost.
      const image = yield* Jvm.acquire(NativeImage, (images) => images.read(stream as $java.io.InputStream));
      const transparency = image.computeTransparency();
      const original = checksum(image);
      const mips = Java.from(MipmapGenerator.generateMipLevels(
        Identifier.withDefaultNamespace(name), Java.to([image], "com.mojang.blaze3d.platform.NativeImage[]"), 4,
        texture?.mipmapStrategy() ?? MipmapStrategy.AUTO, texture?.alphaCutoffBias() ?? 0, transparency,
      ));
      const line = yield* json({
        sprite: name,
        width: contents.width(),
        height: contents.height(),
        transparent: transparency.hasTransparent(),
        translucent: transparency.hasTranslucent(),
        // fastutil's IntList has no generated members.
        frames: Array.map(elements(contents.getUniqueFrames(), "SpriteContents.getUniqueFrames"), (frame) => number(frame, "a frame")),
        original,
        mips: Array.map(mips, (mip) => checksum(mip)),
      }).pipe(Effect.orDie);
      sprites.push(line);
      // Level 0 is the image itself, closed with the scope.
      for (const level of mips.slice(1)) level.close();
    }));
  }
  const lines: Array<string> = [];
  const sides = [null, ...Direction.values()];
  const blocks = BuiltInRegistries.BLOCK.iterator();
  while (blocks.hasNext()) {
    const block = blocks.next();
    const name = BuiltInRegistries.BLOCK.getKey(block).getPath();
    // Guava's ImmutableList has no generated members.
    const states = Array.map(elements(block.getStateDefinition().getPossibleStates(), "StateDefinition.getPossibleStates"), (state) => instance(BlockState, state, "a block state"));
    for (const state of states) {
      const pairs = Array.filter(String.split(/\[(.*)\]$/.exec(globalThis.String(state.toString()))?.[1] ?? "", ","), (pair) => pair !== "");
      const properties = Record.fromEntries(Array.map(pairs, (pair) => {
        const [key, value] = String.split(pair, "=");
        return [key, value] as const;
      }));
      const parts = new ArrayList();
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
              sprite: globalThis.String(sprite.contents().name().getPath()),
              tintIndex: info.tintIndex(),
              shade: info.shadeDirectionOverride()?.getSerializedName() ?? null,
              lightEmission: info.lightEmission(),
              layer: globalThis.String(info.layer().name()),
            });
          }
          if (list.length > 0) faces[side === null ? "none" : side.getSerializedName()] = list;
        }
        baked.push({ ambientOcclusion: part.useAmbientOcclusion(), faces });
      }
      const line = yield* json({ block: name, properties, parts: baked }).pipe(Effect.orDie);
      lines.push(line);
    }
  }
  yield* Jvm.attempt(Files, (files) => files.writeString(directory.resolve("sprites.ndjson"), `${Array.join(sprites, "\n")}\n`));
  // Written aside and moved last, so the test never reads half a file.
  const written = directory.resolve("blocks.ndjson");
  const temporary = directory.resolve("blocks.ndjson.tmp");
  yield* Jvm.attempt(Files, (files) => files.deleteIfExists(written));
  yield* Jvm.attempt(Files, (files) => files.writeString(temporary, `${Array.join(lines, "\n")}\n`));
  yield* Jvm.attempt(Files, (files) => files.move(temporary, written));
  yield* Effect.log(`oracle: ${lines.length} block states and ${sprites.length} sprites written`);
}));
