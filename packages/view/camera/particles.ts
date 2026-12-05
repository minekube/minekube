import * as World from "../src/World.ts";

// Particles as the client draws them: each tick the camera has the client's own particle groups
// extract what they draw (`QuadParticleRenderState`) at the start and at the end of the tick, and
// sends both, so the browser moves them in between. Nothing here knows a kind of particle: what a
// flame or a splash looks like is the client's. Sprites go by name, with their atlas, since the
// browser has no copy of the client's atlases.

const Frustum = Java.type("net.minecraft.client.renderer.culling.Frustum");
const QuadParticleRenderState = Java.type("net.minecraft.client.renderer.state.level.QuadParticleRenderState");
const TextureAtlas = Java.type("net.minecraft.client.renderer.texture.TextureAtlas");
/** The JDK's `Arrays`, which the generated types leave out. */
const Arrays = (Java.type as (name: string) => { copyOf(array: unknown, length: number): unknown })("java.util.Arrays");

interface Reflected {
  getDeclaredField(name: string): { setAccessible(value: boolean): void; get(target: unknown): unknown };
}
const field = (type: unknown, name: string) => {
  const found = (type as Reflected).getDeclaredField(name);
  found.setAccessible(true);
  return found;
};

/** Bytes a particle, as `World.Particles` describes them. */
const size = 56;

/** Where the sprites of an atlas are, in cells of 1/64 of it, to find the one a texture coordinate falls in. */
interface Sprites {
  readonly cells: Map<number, Array<readonly [u0: number, v0: number, u1: number, v1: number, name: string]>>;
}
const cell = (u: number, v: number) => Math.floor(u * 64) * 64 + Math.floor(v * 64);

export const make = (minecraft: $net.minecraft.client.Minecraft) => {
  const groups = field((minecraft.particleEngine as unknown as { getClass(): unknown }).getClass(), "particles");
  const storages = field(QuadParticleRenderState.class, "particles");
  let storage: { readonly floats: ReturnType<typeof field>; readonly ints: ReturnType<typeof field>; readonly count: ReturnType<typeof field> } | undefined;
  const textureByName = field(TextureAtlas.class, "texturesByName");
  const atlases = new Map<string, Sprites>();
  /** The sprite names sent, `<atlas> <sprite>`, by their number. */
  let numbers = new Map<string, number>();
  let sentEmpty = true;
  /** The particles last sent, to send nothing while they stand still (a frozen game). */
  let last = new Uint8Array(0);
  let lastEye: ReadonlyArray<number> = [];
  /** The groups' render states: each group keeps one, which the client clears only as it extracts its next frame. */
  const states = new Set<$net.minecraft.client.renderer.state.level.ParticleGroupRenderState>();

  const spriteAt = (atlas: string, u: number, v: number) => {
    let sprites = atlases.get(atlas);
    if (sprites === undefined) {
      const texture = minecraft.getTextureManager().getTexture(Java.type("net.minecraft.resources.Identifier").parse(atlas));
      sprites = { cells: new Map() };
      if (texture instanceof TextureAtlas) {
        const byName = textureByName.get(texture) as $java.util.Map<unknown, $net.minecraft.client.renderer.texture.TextureAtlasSprite>;
        for (const sprite of byName.values()) {
          const entry = [sprite.getU0(), sprite.getV0(), sprite.getU1(), sprite.getV1(), String(sprite.contents().name())] as const;
          for (let x = Math.floor(entry[0] * 64); x <= Math.floor(entry[2] * 64); x++) {
            for (let y = Math.floor(entry[1] * 64); y <= Math.floor(entry[3] * 64); y++) {
              const key = x * 64 + y;
              const list = sprites.cells.get(key) ?? [];
              list.push(entry);
              sprites.cells.set(key, list);
            }
          }
        }
      }
      atlases.set(atlas, sprites);
    }
    return sprites.cells.get(cell(u, v))?.find(([u0, v0, u1, v1]) => u >= u0 && u <= u1 && v >= v0 && v <= v1);
  };

  /** The particles of every quad group, by layer, at `partial`: 12 floats and 2 ints each. */
  const extract = (partial: number) => {
    const camera = minecraft.gameRenderer.mainCamera();
    const frustum = new Frustum(camera.getCullFrustum()).offset(-3);
    const out: Array<{ readonly atlas: string; readonly translucent: boolean; readonly floats: ArrayLike<number>; readonly ints: ArrayLike<number> }> = [];
    for (const state of states) state.clear();
    for (const group of (groups.get(minecraft.particleEngine) as $java.util.Map<unknown, $net.minecraft.client.particle.ParticleGroup<any>>).values()) {
      if (group.isEmpty()) continue;
      let state = group.extractRenderState(frustum, camera, partial);
      if (!states.has(state)) {
        // First seen: it may still hold the client's last frame.
        states.add(state);
        state.clear();
        state = group.extractRenderState(frustum, camera, partial);
      }
      if (!(state instanceof QuadParticleRenderState)) continue;
      const byLayer = storages.get(state) as $java.util.Map<$net.minecraft.client.particle.SingleQuadParticle$Layer, unknown>;
      for (const entry of byLayer.entrySet()) {
        const layer = entry.getKey(), stored = entry.getValue();
        if (storage === undefined) {
          const type = (stored as { getClass(): unknown }).getClass();
          storage = { floats: field(type, "floatValues"), ints: field(type, "intValues"), count: field(type, "currentParticleIndex") };
        }
        const count = storage.count.get(stored) as number;
        if (count === 0) continue;
        // Two calls into the client for every particle of the layer.
        out.push({
          atlas: String(layer.textureAtlasLocation()),
          translucent: layer.translucent(),
          floats: Java.from(Arrays.copyOf(storage.floats.get(stored), count * 12) as never) as Array<number>,
          ints: Java.from(Arrays.copyOf(storage.ints.get(stored), count * 2) as never) as Array<number>,
        });
      }
      state.clear();
    }
    return out;
  };

  return {
    clear: () => {
      numbers = new Map();
      sentEmpty = true;
      last = new Uint8Array(0);
    },
    tick: (time: number): World.Particles | undefined => {
      const start = extract(0), end = extract(1);
      const count = end.reduce((sum, layer) => sum + layer.floats.length / 12, 0);
      if (count === 0) {
        if (sentEmpty) return undefined;
        sentEmpty = true;
        last = new Uint8Array(0);
        return World.Particles.make({ time, eye: [0, 0, 0], particles: new Uint8Array(0) });
      }
      sentEmpty = false;
      const camera = minecraft.gameRenderer.mainCamera();
      const eye = camera.position(), turn = camera.rotation();
      // The camera's rotation undone: what is left turns the particle from facing the camera.
      const [cx, cy, cz, cw] = [-turn.x, -turn.y, -turn.z, turn.w];
      const bytes = new DataView(new ArrayBuffer(count * size));
      const named: Array<string> = [];
      let written = 0;
      end.forEach((layer, index) => {
        const before = start[index];
        // The same particles in the same order, unless one went out of view in between.
        const moved = before !== undefined && before.atlas === layer.atlas && before.floats.length === layer.floats.length ? before.floats : layer.floats;
        for (let particle = 0; particle < layer.floats.length / 12; particle++) {
          const f = particle * 12;
          const [u0, u1, v0, v1] = [layer.floats[f + 8]!, layer.floats[f + 9]!, layer.floats[f + 10]!, layer.floats[f + 11]!];
          const sprite = spriteAt(layer.atlas, (u0 + u1) / 2, (v0 + v1) / 2);
          if (sprite === undefined) continue;
          const key = `${layer.atlas} ${sprite[4]}`;
          let number = numbers.get(key);
          if (number === undefined) {
            numbers.set(key, (number = numbers.size));
            named.push(key);
          }
          const at = written * size;
          for (let axis = 0; axis < 3; axis++) {
            bytes.setFloat32(at + axis * 4, moved[f + axis]!, true);
            bytes.setFloat32(at + 12 + axis * 4, layer.floats[f + axis]!, true);
          }
          const [qx, qy, qz, qw] = [layer.floats[f + 3]!, layer.floats[f + 4]!, layer.floats[f + 5]!, layer.floats[f + 6]!];
          // conjugate(camera) * particle
          const relative = [
            cw * qx + cx * qw + cy * qz - cz * qy,
            cw * qy - cx * qz + cy * qw + cz * qx,
            cw * qz + cx * qy - cy * qx + cz * qw,
            cw * qw - cx * qx - cy * qy - cz * qz,
          ];
          relative.forEach((value, part) => bytes.setInt16(at + 24 + part * 2, Math.round(Math.max(-1, Math.min(1, value)) * 32767), true));
          bytes.setFloat32(at + 32, moved[f + 7]!, true);
          bytes.setFloat32(at + 36, layer.floats[f + 7]!, true);
          const [su0, sv0, su1, sv1] = sprite;
          [(u0 - su0) / (su1 - su0), (u1 - su0) / (su1 - su0), (v0 - sv0) / (sv1 - sv0), (v1 - sv0) / (sv1 - sv0)]
            .forEach((value, part) => bytes.setUint16(at + 40 + part * 2, Math.round(Math.max(0, Math.min(1, value)) * 65535), true));
          bytes.setUint16(at + 48, number | (layer.translucent ? 0x8000 : 0), true);
          const light = layer.ints[particle * 2 + 1]!;
          bytes.setUint8(at + 50, light & 0xff);
          bytes.setUint8(at + 51, (light >> 16) & 0xff);
          bytes.setUint32(at + 52, layer.ints[particle * 2]! >>> 0, true);
          written++;
        }
      });
      const particles = new Uint8Array(bytes.buffer).slice(0, written * size);
      const eyeAt = [eye.x, eye.y, eye.z] as const;
      const same = named.length === 0 && particles.length === last.length && particles.every((byte, index) => byte === last[index]) && eyeAt.every((value, axis) => value === lastEye[axis]);
      last = particles;
      lastEye = eyeAt;
      if (same) return undefined;
      return World.Particles.make({ time, eye: [...eyeAt], ...(named.length === 0 ? {} : { sprites: named }), particles });
    },
  };
};
