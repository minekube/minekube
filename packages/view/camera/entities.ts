import { Jvm } from "@minekube/client";
import { Effect, Exit, Scope } from "effect";
import * as World from "../src/World.ts";
import type * as Environment from "../src/Environment.ts";

// Entities and block entities as the client draws them, for the camera (`camera.ts`). Each tick the
// client's own renderers extract a render state (`extractEntity`, `tryExtractRenderState`) and
// submit it into a `SubmitNodeStorage` of our own; every `ModelFeatureRenderer.Submit` they leave
// there is a model with its render type, pose, light, overlay and tint. `setupAnim` poses its parts
// as the client would draw them now. A model's geometry goes out once (`Models`), then per tick
// only the part poses away from their initial pose (`Entities`), and only for entities that changed.
// Items and block models (`ItemFeatureRenderer.Submit`, `BlockModelFeatureRenderer.Submit`) are
// baked quads; their geometry goes out once too, as a mesh. No renderer, model or texture is named
// here: whatever the client draws with a model or quads comes along.
const SubmitNodeStorage = Java.type("net.minecraft.client.renderer.SubmitNodeStorage");
const PoseStack = Java.type("com.mojang.blaze3d.vertex.PoseStack");
const ModelSubmit = Java.type("net.minecraft.client.renderer.feature.ModelFeatureRenderer$Submit");
const ItemSubmit = Java.type("net.minecraft.client.renderer.feature.ItemFeatureRenderer$Submit");
const BlockSubmit = Java.type("net.minecraft.client.renderer.feature.BlockModelFeatureRenderer$Submit");
const VertexConsumer = Java.type("com.mojang.blaze3d.vertex.VertexConsumer");
const QuadInstance = Java.type("com.mojang.blaze3d.vertex.QuadInstance");
const Direction = Java.type("net.minecraft.core.Direction");
const DynamicTexture = Java.type("net.minecraft.client.renderer.texture.DynamicTexture");
const TextSubmit = Java.type("net.minecraft.client.renderer.feature.TextFeatureRenderer$Submit");
const TextContent = Java.type("net.minecraft.client.renderer.feature.TextFeatureRenderer$Content$Text");
const GlyphVisitor = Java.type("net.minecraft.client.gui.Font$GlyphVisitor");
const DisplayMode = Java.type("net.minecraft.client.gui.Font$DisplayMode");
const StagedVertexBuffer = Java.type("net.minecraft.client.renderer.StagedVertexBuffer");
const StagedDraw = Java.type("net.minecraft.client.renderer.StagedVertexBuffer$Draw");
const FeatureFrameContext = Java.type("net.minecraft.client.renderer.feature.FeatureFrameContext");
const FeatureRenderDispatcher = Java.type("net.minecraft.client.renderer.feature.FeatureRenderDispatcher");
const RenderTypeFeatureRenderer = Java.type("net.minecraft.client.renderer.feature.RenderTypeFeatureRenderer");
const TextureAtlas = Java.type("net.minecraft.client.renderer.texture.TextureAtlas");
const PrimitiveTopology = Java.type("com.mojang.renderpearl.api.pipeline.PrimitiveTopology");
const JavaList = Java.type("java.util.List");
const Identifier = Java.type("net.minecraft.resources.Identifier");
const TextureAtlasSprite = Java.type("net.minecraft.client.renderer.texture.TextureAtlasSprite");
const LocalPlayer = Java.type("net.minecraft.client.player.LocalPlayer");
const Matrix4f = Java.type("org.joml.Matrix4f");
const RenderSystem = Java.type("com.mojang.blaze3d.systems.RenderSystem");
const ProjectionType = Java.type("com.mojang.blaze3d.ProjectionType");
const RenderType = Java.type("net.minecraft.client.renderer.rendertype.RenderType");
const RenderSetup = Java.type("net.minecraft.client.renderer.rendertype.RenderSetup");
const OverlayTexture = Java.type("net.minecraft.client.renderer.texture.OverlayTexture");
const Lighting = Java.type("com.mojang.blaze3d.platform.Lighting");
const CardinalLightingType = Java.type("net.minecraft.world.level.CardinalLighting$Type");

/**
 * What the client keeps private but draws with: the texture of a render type, the pixels of the
 * overlay texture, the light directions. Read through reflection, field by its name in the client.
 */
interface Reflected {
  getDeclaredField(name: string): { setAccessible(on: boolean): void; get(target: unknown): unknown; set(target: unknown, value: unknown): void };
  getDeclaredMethod(name: string): { setAccessible(on: boolean): void; invoke(target: unknown): unknown };
  getDeclaredConstructor(): { setAccessible(on: boolean): void; newInstance(): unknown };
}
const field = (type: { readonly class: unknown }, name: string) => {
  const found = (type.class as Reflected).getDeclaredField(name);
  found.setAccessible(true);
  return found;
};
const classOf = (value: unknown) => ({ class: (value as { getClass(): unknown }).getClass() });
const method = (type: { readonly class: unknown }, name: string) => {
  const found = (type.class as Reflected).getDeclaredMethod(name);
  found.setAccessible(true);
  return found;
};

/** The JDK's `ByteBuffer`, which the generated types leave opaque. */
interface Bytes {
  get(index: number): number;
  getFloat(index: number): number;
  getShort(index: number): number;
  limit(): number;
}

/**
 * A vertex as the client wrote it into a buffer: position, texture coordinates, color, overlay and
 * light coordinates, normal. What a format lacks stays at its default.
 */
interface Written {
  x: number;
  y: number;
  z: number;
  u: number;
  v: number;
  color: number;
  overlay: number;
  light: number;
  nx: number;
  ny: number;
  nz: number;
}

/** The vertices in `bytes`, laid out as `format` says (`DefaultVertexFormat`: attributes by name). */
const decode = (bytes: Bytes, format: $com.mojang.renderpearl.api.vertex.VertexFormat): Array<Written> => {
  const size = format.getVertexSize();
  const at = (name: string) => format.getElement(name)?.offset() ?? -1;
  const position = at("Position"), color = at("Color"), uv0 = at("UV0"), uv1 = at("UV1"), uv2 = at("UV2"), normal = at("Normal");
  const out: Array<Written> = [];
  for (let start = 0; start + size <= bytes.limit(); start += size) {
    const byte = (offset: number) => bytes.get(start + offset) & 0xff;
    const signed = (offset: number) => (bytes.get(start + offset) << 24) >> 24;
    const short = (offset: number) => bytes.getShort(start + offset) & 0xffff;
    out.push({
      x: bytes.getFloat(start + position),
      y: bytes.getFloat(start + position + 4),
      z: bytes.getFloat(start + position + 8),
      u: uv0 < 0 ? 0 : bytes.getFloat(start + uv0),
      v: uv0 < 0 ? 0 : bytes.getFloat(start + uv0 + 4),
      // RGBA8 in memory.
      color: color < 0 ? -1 : ((byte(color + 3) << 24) | (byte(color) << 16) | (byte(color + 1) << 8) | byte(color + 2)),
      overlay: uv1 < 0 ? -1 : short(uv1) | (short(uv1 + 2) << 16),
      light: uv2 < 0 ? 0xf000f0 : short(uv2) | (short(uv2 + 2) << 16),
      nx: normal < 0 ? 0 : signed(normal) / 127,
      ny: normal < 0 ? 1 : signed(normal + 1) / 127,
      nz: normal < 0 ? 0 : signed(normal + 2) / 127,
    });
  }
  return out;
};

const renderSetup = field(RenderType, "state");
const setupTextures = field(RenderSetup, "textures");
const setupLightmap = field(RenderSetup, "useLightmap");
const setupOverlay = field(RenderSetup, "useOverlay");
const setupLayering = field(RenderSetup, "layeringTransform");
const setupTextureTransform = field(RenderSetup, "textureTransform");
const TextureTransform = Java.type("net.minecraft.client.renderer.rendertype.TextureTransform");
/** A map that forgets a key once nothing else holds it; the JDK's, which the generated types leave out. */
const WeakHashMap = (Java.type as unknown as (name: string) => new () => $java.util.Map<unknown, unknown>)("java.util.WeakHashMap");
const FoilType = Java.type("net.minecraft.client.renderer.item.ItemStackRenderState$FoilType");
const projectionType = field(RenderSystem, "projectionType");

/** A vertex as the client writes it into a `VertexConsumer`. */
interface Vertex {
  x: number;
  y: number;
  z: number;
  color: number;
  u: number;
  v: number;
}

/**
 * A `VertexConsumer` that keeps what the client's code writes into it, with the identity pose:
 * the client's own code computes the vertices (a quad's packed texture coordinates are a `long`
 * that a JavaScript number cannot hold exactly; a glyph's corners, shadow and bold offsets).
 */
const recorder = (() => {
  let out: Array<Vertex> = [];
  let self: unknown;
  const last = () => out[out.length - 1]!;
  const Recorder = Java.extend(VertexConsumer, {
    addVertex: (...args: Array<unknown>) => {
      // `addVertex(x, y, z, color, u, v, overlay, light, nx, ny, nz)`, or a position, after a pose
      // that is the identity here.
      if (args.length === 11) {
        const [x, y, z, color, u, v] = args as Array<number>;
        out.push({ x: x!, y: y!, z: z!, color: color!, u: u!, v: v! });
        return;
      }
      const [x, y, z] = args.slice(-3) as Array<number>;
      out.push({ x: x!, y: y!, z: z!, color: -1, u: 0, v: 0 });
      return self;
    },
    setColor: (...args: Array<number>) => {
      last().color = args.length === 1 ? args[0]! : ((args[3]! << 24) | (args[0]! << 16) | (args[1]! << 8) | args[2]!);
      return self;
    },
    setUv: (u: number, v: number) => {
      last().u = u;
      last().v = v;
      return self;
    },
    setUv1: () => self,
    setUv2: () => self,
    setUv3: () => self,
    setLight: () => self,
    setOverlay: () => self,
    setNormal: () => self,
    setLineWidth: () => self,
  });
  const consumer = new Recorder();
  self = consumer;
  const pose = new PoseStack().last();
  return {
    consumer,
    pose,
    matrix: pose.pose(),
    /** What `write` wrote. */
    record: (write: () => void) => {
      out = [];
      write();
      return out;
    },
  };
})();
const quadInstance = new QuadInstance();

/**
 * The directions entities are lit from in `level`, as `Lighting.updateLevel` picks them for the
 * dimension's `CardinalLighting.Type`.
 */
export const lights = (level: $net.minecraft.client.multiplayer.ClientLevel): Environment.Lights => {
  const nether = level.dimensionType().cardinalLightType() === CardinalLightingType.NETHER;
  const read = (name: string) => {
    const vector = field(Lighting, `${nether ? "NETHER_" : ""}${name}`).get(null) as $org.joml.Vector3fc;
    return [vector.x(), vector.y(), vector.z()] as const;
  };
  return { light0: read("DIFFUSE_LIGHT_0"), light1: read("DIFFUSE_LIGHT_1") };
};

const matrix4 = (value: $org.joml.Matrix4fc) => {
  const out: Array<number> = [];
  for (let column = 0; column < 4; column++) for (let row = 0; row < 4; row++) out.push(value.get(column, row));
  return out;
};
const matrix3 = (value: $org.joml.Matrix3f) => {
  const out: Array<number> = [];
  for (let column = 0; column < 3; column++) for (let row = 0; row < 3; row++) out.push(value.get(column, row));
  return out;
};
const pose = (part: $net.minecraft.client.model.geom.PartPose) =>
  [part.x(), part.y(), part.z(), part.xRot(), part.yRot(), part.zRot(), part.xScale(), part.yScale(), part.zScale()];

/** A model sent: its number and its parts, in the order of `World.Model.parts`. */
interface Known {
  readonly number: number;
  readonly parts: ReadonlyArray<{ readonly part: $net.minecraft.client.model.geom.ModelPart; readonly initial: ReadonlyArray<number> }>;
}

export interface Entities {
  /** The frames for this tick: new models and render types, then the entities that changed. */
  /**
   * The frames for this tick. `drawn` says whether the client draws the section at a block position:
   * as `LevelExtractor.isEntityVisible`, an entity in a section it does not draw is left out.
   */
  readonly tick: (level: $net.minecraft.client.multiplayer.ClientLevel, camera: $net.minecraft.client.renderer.state.level.CameraRenderState, time: number, drawn: (pos: $net.minecraft.core.BlockPos) => boolean) => ReadonlyArray<World.Frame>;
  /** Block entities of a section the camera sent, to draw from now on (replacing what it had). */
  readonly section: (key: string, blockEntities: ReadonlyArray<$net.minecraft.world.level.block.entity.BlockEntity>) => void;
  /** A section the browser forgot. */
  readonly unload: (key: string) => void;
  /** Starts over: a new world, so the browser forgot every model too. */
  readonly clear: () => void;
  /** Frees what it holds outside the JavaScript heap. */
  readonly close: () => void;
}

export const make = (minecraft: $net.minecraft.client.Minecraft): Entities => {
  const dispatcher = minecraft.getEntityRenderDispatcher();
  const blockDispatcher = minecraft.getBlockEntityRenderDispatcher();
  const storage = new SubmitNodeStorage();
  const overlayPixels = (field(OverlayTexture, "texture").get(minecraft.gameRenderer.overlayTexture()) as $net.minecraft.client.renderer.texture.DynamicTexture).getPixels();

  let models = new Map<unknown, Known>();
  /**
   * Render types by number, by what they are: some renderers make a new one each frame (a charged
   * creeper's swirl, a breeze's wind), which only differ in their texture transform. The ones seen
   * are remembered weakly, so those can go.
   */
  let renderTypes = new Map<string, number>();
  let renderTypesSeen = new WeakHashMap() as $java.util.Map<unknown, number>;
  let newModels: Array<World.Model> = [];
  let newRenderTypes: Array<World.RenderType> = [];
  let newTextures: Array<World.Texture> = [];
  /** Counts `clear`s: a glyph read back for a world that is gone is dropped. */
  let cleared = 0;
  /** Meshes by the quads (and the render type of a block model) they hold. */
  let meshes = new Map<string, number>();
  let newMeshes: Array<World.Mesh> = [];
  /** Every quad seen, numbered, to name a mesh by its quads. */
  let quads = new Map<unknown, number>();
  /** What the browser has of each entity, as the line it was sent in. */
  let shown = new Map<string, string>();
  const blockEntities = new Map<string, ReadonlyArray<$net.minecraft.world.level.block.entity.BlockEntity>>();

  const model = (root: $net.minecraft.client.model.geom.ModelPart): Known => {
    let known = models.get(root);
    if (known !== undefined) return known;
    // `visit` walks the tree as `render` draws it and names each part by its path from the root.
    const parts: Array<{ part: $net.minecraft.client.model.geom.ModelPart; parent: number; initial: ReadonlyArray<number>; faces: Array<number> }> = [];
    const byPath = new Map<string, number>();
    const at = (path: string): number => {
      const found = byPath.get(path);
      if (found !== undefined) return found;
      const cut = path.lastIndexOf("/");
      const parent = path === "" ? -1 : at(path.slice(0, cut));
      const part = parent === -1 ? root : parts[parent]!.part.getChild(path.slice(cut + 1));
      parts.push({ part, parent, initial: pose(part.getInitialPose()), faces: [] });
      byPath.set(path, parts.length - 1);
      return parts.length - 1;
    };
    root.visit(new PoseStack(), (_pose: unknown, path: string, _index: number, cube: $net.minecraft.client.model.geom.ModelPart$Cube) => {
      const faces = parts[at(path)]!.faces;
      for (const polygon of cube.polygons) {
        const normal = polygon.normal();
        faces.push(normal.x(), normal.y(), normal.z());
        for (const vertex of polygon.vertices()) faces.push(vertex.x(), vertex.y(), vertex.z(), vertex.u(), vertex.v());
      }
    });
    known = { number: models.size, parts };
    models.set(root, known);
    newModels.push({
      parts: parts.map(({ parent, initial, faces }) => ({ parent, pose: initial, faces: new Uint8Array(new Float32Array(faces).buffer) })),
    });
    return known;
  };

  /** The texture a render type draws with (`Sampler0`), by name. */
  const textureNames = new WeakHashMap() as $java.util.Map<unknown, string>;
  const textureName = (type: $net.minecraft.client.renderer.rendertype.RenderType) => {
    let name = textureNames.get(type);
    if (name !== null && name !== undefined) return name;
    const binding = (setupTextures.get(renderSetup.get(type)) as $java.util.Map<string, unknown>).get("Sampler0");
    name = binding === null || binding === undefined ? "" : String(field(classOf(binding), "location").get(binding));
    textureNames.put(type, name);
    return name;
  };

  /**
   * The texture matrix of `type` right now (`TextureTransform`: the moving enchantment glint, the
   * offset of a swirl), or nothing when it has the default one.
   */
  const textureMatrix = (type: $net.minecraft.client.renderer.rendertype.RenderType) => {
    const transform = setupTextureTransform.get(renderSetup.get(type)) as $net.minecraft.client.renderer.rendertype.TextureTransform;
    return transform === TextureTransform.DEFAULT_TEXTURING ? undefined : matrix4(transform.createMatrix());
  };
  const location = (binding: unknown) => (binding === null || binding === undefined ? null : field(classOf(binding), "location").get(binding) as $net.minecraft.resources.Identifier);

  const renderType = (type: $net.minecraft.client.renderer.rendertype.RenderType): number => {
    const seen = renderTypesSeen.get(type);
    if (seen !== null && seen !== undefined) return seen;
    const setup = renderSetup.get(type);
    const textures = setupTextures.get(setup) as $java.util.Map<string, unknown>;
    const binding = textures.get("Sampler0");
    const pipeline = type.pipeline();
    const defines = pipeline.getShaderDefines();
    const target = pipeline.getColorTargetStates().get(0);
    const blend = target === null ? undefined : target.blendFunction().orElse(null as never);
    const depth = pipeline.getDepthStencilState();
    // The layering transform works on the model-view matrix of the world, a perspective one.
    const modifier = (setupLayering.get(setup) as $net.minecraft.client.renderer.rendertype.LayeringTransform).getModifier();
    const layering = new Matrix4f();
    if (modifier !== null) {
      const before = projectionType.get(null);
      projectionType.set(null, ProjectionType.PERSPECTIVE);
      try {
        modifier.accept(layering);
      } finally {
        projectionType.set(null, before);
      }
    }
    const texture = location(binding);
    const glint = location(textures.get("GlintSampler"));
    const samplers = Object.fromEntries([...textures.entrySet()].flatMap((entry) => {
      const name = String(entry.getKey()), at = location(entry.getValue());
      return name === "Sampler0" || name === "GlintSampler" || at === null ? [] : [[name, String(at)] as const];
    }));
    const equation = (side: $com.mojang.renderpearl.api.pipeline.BlendEquation) => [String(side.sourceFactor().name()), String(side.destFactor().name()), String(side.op().name())] as const;
    const described: World.RenderType = {
      name: String(type).replace(/^RenderType\[([^:]*):.*$/s, "$1"),
      texture: texture === null ? null : String(texture),
      ...(glint === null ? {} : { glint: String(glint) }),
      ...(Object.keys(samplers).length === 0 ? {} : { samplers }),
      shader: String(pipeline.getShaders().get(Java.type("com.mojang.renderpearl.api.pipeline.ShaderType").VERTEX)),
      defines: Object.fromEntries([...defines.values().entrySet()].map((entry) => [String(entry.getKey()), String(entry.getValue())])),
      flags: [...defines.flags()].map(String).sort(),
      cull: pipeline.isCull(),
      blend: blend === undefined || blend === null ? null : { color: equation(blend.color()), alpha: equation(blend.alpha()) },
      depthTest: depth === null ? null : String(depth.depthTest().name()),
      depthWrite: depth === null ? false : depth.writeDepth(),
      depthBias: depth === null ? [0, 0] : [depth.depthBiasScaleFactor(), depth.depthBiasConstant()],
      lightmap: setupLightmap.get(setup) === true,
      overlay: setupOverlay.get(setup) === true,
      layering: matrix4(layering),
      ...(type.sortOnUpload() ? { sort: true } : {}),
    };
    const key = JSON.stringify(described);
    let number = renderTypes.get(key);
    if (number === undefined) {
      number = renderTypes.size;
      renderTypes.set(key, number);
      newRenderTypes.push(described);
      // A texture the client made, a downloaded skin say, is not in the JAR: its pixels go along.
      const made = texture === null ? null : minecraft.getTextureManager().getTexture(texture);
      if (made instanceof DynamicTexture) {
        const image = (made as $net.minecraft.client.renderer.texture.DynamicTexture).getPixels();
        if (image !== null) {
          newTextures.push({ name: String(texture), width: image.getWidth(), height: image.getHeight(), pixels: new Uint8Array(new Uint32Array([...image.getPixels()]).buffer) });
        }
      }
    }
    renderTypesSeen.put(type, number);
    return number;
  };

  /**
   * The mesh of `list`, quads in the order the client draws them; drawn with `type` (a block model)
   * or each quad's own item render type, with the glint when `foil` is `STANDARD` or `SPECIAL`.
   */
  const mesh = (list: ReadonlyArray<$net.minecraft.client.resources.model.geometry.BakedQuad>, type: $net.minecraft.client.renderer.rendertype.RenderType | undefined, foil = "NONE") => {
    const ids = list.map((quad) => {
      let id = quads.get(quad);
      if (id === undefined) quads.set(quad, (id = quads.size));
      return id;
    });
    const key = `${type === undefined ? foil : renderType(type)} ${ids.join(",")}`;
    let number = meshes.get(key);
    if (number !== undefined) return number;
    const groups = new Map<string, { renderType: number; sprite: string; tintIndex: number; emission: number; atlas: readonly [number, number, number, number]; faces: Array<number> }>();
    for (const quad of list) {
      const material = quad.materialInfo();
      const sprite = material.sprite();
      const group = {
        renderType: renderType(type ?? (foil === "SPECIAL" ? material.itemGlintSpecialRenderType() : foil === "STANDARD" ? material.itemGlintRenderType() : material.itemRenderType())),
        sprite: String(sprite.contents().name()),
        tintIndex: material.tintIndex(),
        emission: material.lightEmission(),
        atlas: [sprite.getU0(), sprite.getV0(), sprite.getU1(), sprite.getV1()] as const,
      };
      const groupKey = JSON.stringify(group);
      let found = groups.get(groupKey);
      if (found === undefined) groups.set(groupKey, (found = { ...group, faces: [] }));
      const normal = quad.direction().getUnitVec3f();
      found.faces.push(normal.x(), normal.y(), normal.z());
      // As a fraction of the sprite: the browser has no copy of the client's atlas.
      const u0 = sprite.getU0(), v0 = sprite.getV0(), width = sprite.getU1() - u0, height = sprite.getV1() - v0;
      for (const { x, y, z, u, v } of recorder.record(() => recorder.consumer.putBakedQuad(recorder.pose, quad, quadInstance))) {
        found.faces.push(x, y, z, (u - u0) / width, (v - v0) / height);
      }
    }
    number = meshes.size;
    meshes.set(key, number);
    newMeshes.push({ groups: [...groups.values()].map(({ faces, ...group }) => ({ ...group, faces: new Uint8Array(new Float32Array(faces).buffer) })) });
    return number;
  };

  /**
   * Glyphs live only on the GPU, in the client's font pages (`FontTexture`). Each part of a page a
   * text uses is copied back once, the way `Screenshot` reads a frame, and goes out as a patch of
   * that page's texture with the next frame.
   */
  const read = new Map<string, Set<string>>();
  const readBack = (name: string, texture: $com.mojang.renderpearl.api.textures.GpuTexture, x: number, y: number, width: number, height: number) => {
    let done = read.get(name);
    if (done === undefined) read.set(name, (done = new Set()));
    const key = `${x},${y},${width},${height}`;
    if (done.has(key) || width <= 0 || height <= 0) return;
    done.add(key);
    const size = texture.getFormat().blockSize();
    const device = RenderSystem.getDevice();
    const generation = cleared;
    // The buffer lives until the copy is read, in a Scope of its own.
    const scope = Scope.makeUnsafe();
    const buffer = Effect.runSync(Jvm.acquire(device, (gpu) => gpu.createBuffer(() => "view-camera glyphs", 9, width * height * size)).pipe(Scope.provide(scope)));
    const copied = Effect.scoped(Effect.gen(function* () {
      const view = yield* Effect.acquireRelease(Effect.sync(() => buffer.map(true, false)), (mapped) => Effect.sync(() => mapped.close()));
      // The generated types leave the JDK's `ByteBuffer` opaque; `get(index)` reads one byte.
      const data = view.data() as unknown as { get(index: number): number };
      const pixels = new Uint32Array(width * height);
      for (let at = 0; at < pixels.length; at++) {
        const byte = (offset: number) => data.get(at * size + offset) & 0xff;
        // RGBA8, or one red channel (a grayscale font: the shader reads it as `rrrr`).
        pixels[at] = size === 4 ? ((byte(3) << 24) | (byte(0) << 16) | (byte(1) << 8) | byte(2)) >>> 0 : (byte(0) * 0x01010101) >>> 0;
      }
      if (generation === cleared) newTextures.push({ name, width: texture.getWidth(0), height: texture.getHeight(0), region: [x, y, width, height], pixels: new Uint8Array(pixels.buffer) });
    })).pipe(Effect.ensuring(Scope.close(scope, Exit.void)));
    device.createCommandEncoder().copyTextureToBuffer(texture, buffer, 0, () => Effect.runSync(copied), 0, x, y, width, height);
  };

  /** A `Font.GlyphVisitor` handing each renderable to `accept`. */
  let accept = (_renderable: $net.minecraft.client.gui.font.TextRenderable) => {};
  const Visitor = Java.extend(GlyphVisitor, { acceptRenderable: (renderable: $net.minecraft.client.gui.font.TextRenderable) => accept(renderable) });
  const visitor = new Visitor();

  /** `TextFeatureRenderer.buildGroup` for one submit, as a mesh: the glyphs, with their colors, in text space. */
  const text = (submit: $net.minecraft.client.renderer.feature.TextFeatureRenderer$Submit) => {
    const font = minecraft.font;
    const groups = new Map<string, { renderType: number; sprite: string; tintIndex: number; emission: number; color: number; faces: Array<number> }>();
    let mode = submit.displayMode();
    accept = (renderable: $net.minecraft.client.gui.font.TextRenderable) => {
      const type = renderable.renderType(mode);
      const number = renderType(type);
      const page = textureName(type);
      const texture = renderable.textureView().texture();
      const width = texture.getWidth(0), height = texture.getHeight(0);
      const vertices = recorder.record(() => renderable.render(recorder.matrix, recorder.consumer, submit.lightCoords(), false));
      for (let at = 0; at + 4 <= vertices.length; at += 4) {
        const quad = vertices.slice(at, at + 4);
        const group = { renderType: number, sprite: page, tintIndex: -1, emission: 0, color: quad[0]!.color };
        const key = JSON.stringify(group);
        let found = groups.get(key);
        if (found === undefined) groups.set(key, (found = { ...group, faces: [] }));
        found.faces.push(0, 0, 0);
        for (const { x, y, z, u, v } of quad) found.faces.push(x, y, z, u, v);
        const us = quad.map((vertex) => vertex.u * width), vs = quad.map((vertex) => vertex.v * height);
        const x0 = Math.max(0, Math.floor(Math.min(...us))), y0 = Math.max(0, Math.floor(Math.min(...vs)));
        readBack(page, texture, x0, y0, Math.min(width, Math.ceil(Math.max(...us))) - x0, Math.min(height, Math.ceil(Math.max(...vs))) - y0);
      }
    };
    const content = submit.content();
    if (content instanceof TextContent) {
      const line = content as $net.minecraft.client.renderer.feature.TextFeatureRenderer$Content$Text;
      if (line.outlineColor() === 0) {
        font.prepareText(line.string(), line.x(), line.y(), line.color(), line.dropShadow(), false, line.backgroundColor()).visit(visitor);
      } else {
        // A glowing sign: the outline, then the text over it.
        const outline = font.prepare8xTextOutline(line.string(), line.x(), line.y(), line.outlineColor());
        const over = font.prepareText(line.string(), line.x(), line.y(), line.color(), false, false, 0);
        mode = DisplayMode.NORMAL;
        outline.visit(visitor);
        mode = DisplayMode.POLYGON_OFFSET;
        over.visit(visitor);
      }
    } else {
      const background = content as $net.minecraft.client.renderer.feature.TextFeatureRenderer$Content$StandaloneBackground;
      visitor.acceptRenderable(font.prepareBackground(background.x0(), background.y0(), background.x1(), background.y1(), background.color()));
    }
    const list = [...groups.values()];
    const key = `text ${JSON.stringify(list)}`;
    let number = meshes.get(key);
    if (number === undefined) {
      number = meshes.size;
      meshes.set(key, number);
      newMeshes.push({ groups: list.map(({ faces, ...group }) => ({ ...group, faces: new Uint8Array(new Float32Array(faces).buffer) })) });
    }
    return number;
  };

  /** The overlay color at packed overlay coordinates. */
  const overlayColor = (coords: number) => overlayPixels.getPixel(coords & 0xffff, coords >>> 16) >>> 0;

  /**
   * Every other feature (shadows, flames, leashes, falling blocks, custom geometry) is drawn by a
   * fresh instance of the client's own feature renderer into a vertex buffer of our own, as
   * `FeatureRenderDispatcher.prepareFrame` does, and read back as the client wrote it. The buffer
   * notes which render type each draw is for; nothing is uploaded.
   */
  let preparing: unknown;
  const currentGroup = field(RenderTypeFeatureRenderer, "currentGroup");
  const groupsOf = field(RenderTypeFeatureRenderer, "groups");
  const drawFormat = field(StagedDraw, "format");
  const drawTopology = field(StagedDraw, "primitiveTopology");
  const drawSlices = field(StagedDraw, "vertexBufferSlices");
  const freeDraw = method(StagedDraw, "freeVertexData");
  const finishLast = method(StagedVertexBuffer, "finishLastVertexBuilder");
  const drawTypes = new Map<unknown, $net.minecraft.client.renderer.rendertype.RenderType>();
  let lastRenderType: ReturnType<typeof field> | undefined;
  let staged: $net.minecraft.client.renderer.StagedVertexBuffer;
  const Staged = Java.extend(StagedVertexBuffer, {
    getVertexBuilder: (draw: unknown) => {
      const group = currentGroup.get(preparing);
      lastRenderType ??= field(classOf(group), "lastRenderType");
      drawTypes.set(draw, lastRenderType.get(group) as $net.minecraft.client.renderer.rendertype.RenderType);
      return (Java as unknown as { super(of: unknown): $net.minecraft.client.renderer.StagedVertexBuffer }).super(staged).getVertexBuilder(draw as $net.minecraft.client.renderer.StagedVertexBuffer$Draw);
    },
    requestIndexCount: () => {},
  });
  staged = new Staged(() => "view-camera features", 4096);
  // Made when used: block models load after the bundle starts, and again on each resource reload.
  const frameContext = () => new FeatureFrameContext(
    minecraft.gameRenderer.gameRenderState().optionsRenderState,
    minecraft.font,
    minecraft.getModelManager().getBlockStateModelSet(),
    minecraft.getBlockColors(),
    minecraft.getTextureManager(),
    minecraft.getAtlasManager(),
    minecraft.gameRenderer.lightmap(),
    staged,
  );
  const liveRenderers = field(FeatureRenderDispatcher, "featureRenderers");
  const renderers = new Map<unknown, unknown>();
  const rendererFor = (type: unknown) => {
    if (renderers.has(type)) return renderers.get(type);
    const live = liveRenderers.get(minecraft.gameRenderer.featureRenderDispatcher()) as $net.minecraft.client.renderer.feature.FeatureRendererMap;
    const found = live.get(type as $net.minecraft.client.renderer.feature.FeatureRendererType<any>);
    let fresh: unknown;
    if (found instanceof RenderTypeFeatureRenderer) {
      const constructor = (classOf(found).class as Reflected).getDeclaredConstructor();
      constructor.setAccessible(true);
      fresh = constructor.newInstance();
    }
    renderers.set(type, fresh);
    return fresh;
  };

  /** Where each sprite of an atlas is, to find the sprite a texture coordinate falls in. */
  const atlases = new Map<string, ReadonlyArray<readonly [number, number, number, number, string]>>();
  const spriteAt = (atlas: string, u: number, v: number) => {
    let sprites = atlases.get(atlas);
    if (sprites === undefined) {
      const texture = minecraft.getTextureManager().getTexture(Identifier.parse(atlas));
      const byName = texture instanceof TextureAtlas ? (field(TextureAtlas, "texturesByName").get(texture) as $java.util.Map<unknown, $net.minecraft.client.renderer.texture.TextureAtlasSprite>) : null;
      sprites = byName === null ? [] : [...byName.values()].map((sprite) => [sprite.getU0(), sprite.getV0(), sprite.getU1(), sprite.getV1(), String(sprite.contents().name())] as const);
      atlases.set(atlas, sprites);
    }
    return sprites.find(([u0, v0, u1, v1]) => u >= u0 && u <= u1 && v >= v0 && v <= v1);
  };

  /** What the client's feature renderer writes for `node`, as quads by render type and sprite. */
  const feature = (node: $net.minecraft.client.renderer.feature.submit.SubmitNode): Array<World.Geometry> => {
    const renderer = rendererFor(node.featureType()) as $net.minecraft.client.renderer.feature.RenderTypeFeatureRenderer<any> | undefined;
    if (renderer === undefined) return [];
    preparing = renderer;
    drawTypes.clear();
    const context = frameContext();
    renderer.prepareGroup(context, JavaList.of(node), true);
    finishLast.invoke(staged);
    const out = new Map<string, { renderType: number; sprite?: string; vertices: Array<Written> }>();
    for (const group of groupsOf.get(renderer) as $java.util.List<unknown>) {
      for (const draw of field(classOf(group), "draws").get(group) as $java.util.List<unknown>) {
        const type = drawTypes.get(draw);
        const format = drawFormat.get(draw) as $com.mojang.renderpearl.api.vertex.VertexFormat;
        const topology = drawTopology.get(draw);
        if (type === undefined || type.isOutline()) continue;
        const written: Array<Written> = [];
        for (const slice of drawSlices.get(draw) as $java.util.List<$com.mojang.blaze3d.vertex.ByteBufferBuilder$Result>) {
          written.push(...decode(slice.byteBuffer() as unknown as Bytes, format));
        }
        // Triangles become quads whose last corners are one; a strip's every other one turns around.
        const quads: Array<Written> = [];
        if (topology === PrimitiveTopology.QUADS) quads.push(...written);
        else if (topology === PrimitiveTopology.TRIANGLES) for (let at = 0; at + 3 <= written.length; at += 3) quads.push(written[at]!, written[at + 1]!, written[at + 2]!, written[at + 2]!);
        else if (topology === PrimitiveTopology.TRIANGLE_STRIP) {
          for (let at = 0; at + 3 <= written.length; at++) {
            const [a, b, c] = [written[at]!, written[at + 1]!, written[at + 2]!];
            // As OpenGL draws a strip: the last corner gives the triangle its flat color.
            const flat = (vertex: Written) => ({ ...vertex, color: c.color, light: c.light });
            quads.push(...(at % 2 === 0 ? [a, b, c, c] : [b, a, c, c]).map(flat));
          }
        } else continue;
        const number = renderType(type);
        const texture = textureName(type);
        const atlas = texture.includes("textures/atlas/");
        for (let at = 0; at + 4 <= quads.length; at += 4) {
          let corners = quads.slice(at, at + 4);
          let sprite: string | undefined;
          if (atlas) {
            const found = spriteAt(texture, corners.reduce((sum, vertex) => sum + vertex.u, 0) / 4, corners.reduce((sum, vertex) => sum + vertex.v, 0) / 4);
            if (found === undefined) continue;
            const [u0, v0, u1, v1, name] = found;
            sprite = name;
            corners = corners.map((vertex) => ({ ...vertex, u: (vertex.u - u0) / (u1 - u0), v: (vertex.v - v0) / (v1 - v0) }));
          }
          const key = `${number} ${sprite ?? ""}`;
          let group = out.get(key);
          if (group === undefined) out.set(key, (group = { renderType: number, ...(sprite === undefined ? {} : { sprite }), vertices: [] }));
          group.vertices.push(...corners);
        }
        freeDraw.invoke(draw);
      }
    }
    renderer.finishExecute(context);
    staged.endDraw();
    return [...out.values()].map(({ vertices, ...group }) => {
      const bytes = new DataView(new ArrayBuffer(vertices.length * 44));
      vertices.forEach((vertex, index) => {
        const at = index * 44;
        bytes.setFloat32(at, vertex.x, true);
        bytes.setFloat32(at + 4, vertex.y, true);
        bytes.setFloat32(at + 8, vertex.z, true);
        bytes.setFloat32(at + 12, vertex.u, true);
        bytes.setFloat32(at + 16, vertex.v, true);
        bytes.setUint32(at + 20, vertex.color >>> 0, true);
        bytes.setUint32(at + 24, vertex.overlay === -1 ? 0xffffffff : overlayColor(vertex.overlay), true);
        bytes.setUint32(at + 28, vertex.light >>> 0, true);
        bytes.setFloat32(at + 32, vertex.nx, true);
        bytes.setFloat32(at + 36, vertex.ny, true);
        bytes.setFloat32(at + 40, vertex.nz, true);
      });
      return { ...group, vertices: new Uint8Array(bytes.buffer) };
    });
  };

  /** Everything the client's renderers left in the storage since the last call, as submits. */
  const drain = () => {
    const out: Array<World.Submit> = [];
    const meshSubmits: Array<World.MeshSubmit> = [];
    const geometry: Array<World.Geometry> = [];
    storage.drainPhases((phase: $net.minecraft.client.renderer.feature.phase.FeatureRenderPhase<any>) =>
      phase.sortInto((node: unknown) => {
        if (node instanceof ItemSubmit) {
          const submit = node as $net.minecraft.client.renderer.feature.ItemFeatureRenderer$Submit;
          if (submit.outlineColor() !== 0) return;
          const list = [...submit.quads()];
          // With the glint over it: `SPECIAL` (compass, clock) places it by the quad's position (`GLINT_SPECIAL`).
          const foil = list.length === 0 ? "NONE" : String(submit.foilType().name());
          const material = list[0]?.materialInfo();
          const matrix = material === undefined || foil === "NONE" ? undefined : textureMatrix(foil === "SPECIAL" ? material.itemGlintSpecialRenderType() : material.itemGlintRenderType());
          meshSubmits.push({
            mesh: mesh(list, undefined, foil),
            ...(matrix === undefined ? {} : { textureMatrix: matrix }),
            pose: matrix4(submit.pose().pose()),
            normal: matrix3(submit.pose().normal()),
            light: submit.lightCoords(),
            overlay: overlayColor(submit.overlayCoords()),
            tint: -1,
            tints: [...submit.tintLayers()],
          });
          return;
        }
        if (node instanceof TextSubmit) {
          const submit = node as $net.minecraft.client.renderer.feature.TextFeatureRenderer$Submit;
          meshSubmits.push({
            mesh: text(submit),
            pose: matrix4(submit.pose()),
            normal: [1, 0, 0, 0, 1, 0, 0, 0, 1],
            light: submit.lightCoords(),
            overlay: 0xffffffff,
            tint: -1,
            tints: [],
          });
          return;
        }
        if (node instanceof BlockSubmit) {
          const submit = node as $net.minecraft.client.renderer.feature.BlockModelFeatureRenderer$Submit;
          if (submit.renderType().isOutline() || submit.sheetedDecalPose() !== null) return;
          // `BlockModelFeatureRenderer.putPartQuads`: each part's quads by direction, then the rest.
          const list: Array<$net.minecraft.client.resources.model.geometry.BakedQuad> = [];
          for (const part of submit.modelParts()) {
            for (const direction of Direction.values()) list.push(...part.getQuads(direction));
            list.push(...part.getQuads(null));
          }
          meshSubmits.push({
            mesh: mesh(list, submit.renderType()),
            pose: matrix4(submit.pose().pose()),
            normal: matrix3(submit.pose().normal()),
            light: submit.lightCoords(),
            overlay: overlayColor(submit.overlayCoords()),
            tint: submit.tintColor(),
            tints: [...submit.tintLayers()],
          });
          return;
        }
        if (!(node instanceof ModelSubmit)) {
          geometry.push(...feature(node as $net.minecraft.client.renderer.feature.submit.SubmitNode));
          return;
        }
        const submit = node as $net.minecraft.client.renderer.feature.ModelFeatureRenderer$Submit<any>;
        const type = submit.renderType();
        if (type.isOutline() || submit.sheetedDecalPose() !== null) return;
        const target = submit.model();
        target.setupAnim(submit.state());
        const known = model(target.root());
        const poses: Array<Array<number>> = [], hidden: Array<number> = [], skipped: Array<number> = [];
        known.parts.forEach(({ part, initial }, index) => {
          const now = [part.x, part.y, part.z, part.xRot, part.yRot, part.zRot, part.xScale, part.yScale, part.zScale];
          if (now.some((value, at) => value !== initial[at])) poses.push([index, ...now]);
          if (!part.visible) hidden.push(index);
          if (part.skipDraw) skipped.push(index);
        });
        const mapping = submit.uvMapping();
        const overlay = submit.overlayCoords();
        const matrix = textureMatrix(type);
        out.push({
          model: known.number,
          renderType: renderType(type),
          ...(matrix === undefined ? {} : { textureMatrix: matrix }),
          ...(mapping instanceof TextureAtlasSprite ? { sprite: String((mapping as $net.minecraft.client.renderer.texture.TextureAtlasSprite).contents().name()) } : {}),
          pose: matrix4(submit.pose().pose()),
          normal: matrix3(submit.pose().normal()),
          light: submit.lightCoords(),
          overlay: overlayColor(overlay),
          tint: submit.tintedColor(),
          poses,
          hidden,
          skipped,
        });
      }));
    return { submits: out, meshes: meshSubmits, geometry };
  };

  // Geometry bytes as one string each to compare: as JSON, a typed array is an object with a key per byte.
  const unchanged = (_key: string, value: unknown) => {
    if (!(value instanceof Uint8Array)) return value;
    let text = "";
    for (let at = 0; at < value.length; at += 4096) text += String.fromCharCode(...value.subarray(at, at + 4096));
    return text;
  };
  const tick = (level: $net.minecraft.client.multiplayer.ClientLevel, camera: $net.minecraft.client.renderer.state.level.CameraRenderState, time: number, drawn: (pos: $net.minecraft.core.BlockPos) => boolean) => {
    const seen = new Map<string, World.Entity>();
    const eye = camera.pos;
    // As `LevelExtractor.extractVisibleEntities`, but around the eye rather than in its view, and
    // at the end of the tick: the browser moves them between ticks.
    const followed = minecraft.getCameraEntity();
    const detached = !minecraft.options.getCameraType().isFirstPerson();
    for (const entity of level.entitiesForRendering()) {
      if (!entity.shouldRender(eye.x, eye.y, eye.z)) continue;
      const at = entity.blockPosition();
      if (!level.isOutsideBuildHeight(at.getY()) && !drawn(at)) continue;
      if (entity === followed ? !detached : entity instanceof LocalPlayer) continue;
      const state = dispatcher.extractEntity(entity, 1);
      dispatcher.submit(state, camera, 0, 0, 0, new PoseStack(), storage);
      const { submits, meshes, geometry } = drain();
      if (submits.length + meshes.length + geometry.length > 0) {
        seen.set(`e${entity.getId()}`, { id: `e${entity.getId()}`, position: [state.x, state.y, state.z], submits, ...(meshes.length > 0 ? { meshes } : {}), ...(geometry.length > 0 ? { geometry } : {}) });
      }
    }
    for (const list of blockEntities.values()) {
      for (const blockEntity of list) {
        if (blockEntity.isRemoved()) continue;
        // Beacons are drawn as the client draws them from afar too (`shouldRenderOffScreen`), as global block entities.
        const renderer = blockDispatcher.getRenderer(blockEntity);
        if (renderer === null) continue;
        const state = blockDispatcher.tryExtractRenderState(blockEntity, 1, null, renderer.shouldRenderOffScreen());
        if (state === null) continue;
        blockDispatcher.submit(state, new PoseStack(), storage, camera);
        const { submits, meshes, geometry } = drain();
        const pos = blockEntity.getBlockPos();
        const id = `b${pos.getX()},${pos.getY()},${pos.getZ()}`;
        if (submits.length + meshes.length + geometry.length > 0) {
          seen.set(id, { id, position: [pos.getX(), pos.getY(), pos.getZ()], submits, ...(meshes.length > 0 ? { meshes } : {}), ...(geometry.length > 0 ? { geometry } : {}) });
        }
      }
    }
    const changed: Array<World.Entity> = [];
    for (const [id, entity] of seen) {
      const line = JSON.stringify(entity, unchanged);
      if (shown.get(id) === line) continue;
      shown.set(id, line);
      changed.push(entity);
    }
    const removed = [...shown.keys()].filter((id) => !seen.has(id));
    for (const id of removed) shown.delete(id);
    const frames: Array<World.Frame> = [];
    if (newModels.length > 0 || newRenderTypes.length > 0 || newMeshes.length > 0 || newTextures.length > 0) {
      frames.push(World.Models.make({
        models: newModels,
        renderTypes: newRenderTypes,
        ...(newMeshes.length > 0 ? { meshes: newMeshes } : {}),
        ...(newTextures.length > 0 ? { textures: newTextures } : {}),
      }));
      newModels = [];
      newRenderTypes = [];
      newMeshes = [];
      newTextures = [];
    }
    if (changed.length > 0 || removed.length > 0) frames.push(World.Entities.make({ time, entities: changed, removed }));
    return frames;
  };

  return {
    tick,
    section: (key, list) => {
      if (list.length === 0) blockEntities.delete(key);
      else blockEntities.set(key, list);
    },
    unload: (key) => void blockEntities.delete(key),
    clear: () => {
      models = new Map();
      renderTypes = new Map();
      renderTypesSeen = new WeakHashMap() as $java.util.Map<unknown, number>;
      newModels = [];
      newRenderTypes = [];
      meshes = new Map();
      newMeshes = [];
      newTextures = [];
      read.clear();
      cleared++;
      atlases.clear();
      quads = new Map();
      shown = new Map();
      blockEntities.clear();
    },
    close: () => staged.close(),
  };
};

