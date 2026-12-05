import { Schema, Struct } from "effect";

/**
 * How the world looks right now, as the client works it out from game code: the lightmap inputs
 * (`LightmapRenderState`, from the time of day, the dimension and effects), the fog (`FogData`),
 * the brightness of faces by direction (`CardinalLighting` of the dimension), and the two lights
 * entities are lit by (`Lighting`, also by dimension). The browser
 * never computes these; the client sends them in the world stream.
 */

const Vector3 = Schema.Tuple([Schema.Number, Schema.Number, Schema.Number]);

/** `LightmapRenderState`, the inputs of `lightmap.fsh`. */
export const Lightmap = Schema.Struct({
  skyFactor: Schema.Number,
  blockFactor: Schema.Number,
  nightVisionFactor: Schema.Number,
  darknessScale: Schema.Number,
  bossOverlayDarkening: Schema.Number,
  brightness: Schema.Number,
  blockLightTint: Vector3,
  skyLightColor: Vector3,
  ambientColor: Vector3,
  nightVisionColor: Vector3,
});
export type Lightmap = typeof Lightmap.Type;

/** `FogData`, the inputs of `fog.glsl`. */
export const Fog = Schema.Struct({
  color: Schema.Tuple([Schema.Number, Schema.Number, Schema.Number, Schema.Number]),
  environmentalStart: Schema.Number,
  environmentalEnd: Schema.Number,
  renderDistanceStart: Schema.Number,
  renderDistanceEnd: Schema.Number,
  skyEnd: Schema.Number,
  cloudEnd: Schema.Number,
});
export type Fog = typeof Fog.Type;

/** `CardinalLighting`: how bright a face is by the direction it shades as. */
export const Shades = Schema.Struct({
  down: Schema.Number,
  up: Schema.Number,
  north: Schema.Number,
  south: Schema.Number,
  west: Schema.Number,
  east: Schema.Number,
});
export type Shades = typeof Shades.Type;

/** The `Lighting` uniform the client draws entities in the world with: two directions, toward the light. */
export const Lights = Schema.Struct({ light0: Vector3, light1: Vector3 });
export type Lights = typeof Lights.Type;

/** Of the client's `Globals` uniform: how strong the enchantment glint is (the Glint Strength option). */
export const Globals = Schema.Struct({ glintAlpha: Schema.Number });
export type Globals = typeof Globals.Type;

/**
 * `SkyRenderState`: what the client draws the sky from. `skybox` is `NONE` where it draws none
 * (also under lava or powder snow, or blinded), `OVERWORLD` or `END`; angles are in radians; `moon`
 * is the celestial sprite of the moon's phase (`moon/full_moon`).
 */
export const Sky = Schema.Struct({
  skybox: Schema.String,
  sunAngle: Schema.Number,
  moonAngle: Schema.Number,
  starAngle: Schema.Number,
  rainBrightness: Schema.Number,
  starBrightness: Schema.Number,
  sunriseColor: Schema.Array(Schema.Number),
  moon: Schema.String,
  skyColor: Vector3,
  /** Below the horizon and not under water: the sky's lower half is dark. */
  darkDisc: Schema.Boolean,
  /** In the End: how bright its flash is, and where (`EndFlashState`: x and y angles in degrees); absent from older streams. */
  endFlash: Schema.optionalKey(Vector3),
});
export type Sky = typeof Sky.Type;

/**
 * What the client draws clouds from (`CloudRenderer.prepare`): their color (0xAARRGGBB, the
 * `CLOUD_COLOR` attribute), the height of their bottom, the Clouds option (`OFF` where the client
 * draws none, also with a clear color, `FAST` or `FANCY`) and the Cloud Distance option in chunks.
 */
export const Clouds = Schema.Struct({ color: Schema.Number, height: Schema.Number, status: Schema.String, range: Schema.Number });
export type Clouds = typeof Clouds.Type;

export const Environment = Schema.Struct({ lightmap: Lightmap, fog: Fog, shades: Shades, lights: Lights, globals: Globals, sky: Sky, clouds: Clouds });
export type Environment = typeof Environment.Type;

/** Only the fields of an environment that changed. */
export const Change = Schema.Struct({
  lightmap: Schema.optionalKey(Lightmap.mapFields(Struct.map(Schema.optionalKey))),
  fog: Schema.optionalKey(Fog.mapFields(Struct.map(Schema.optionalKey))),
  shades: Schema.optionalKey(Shades.mapFields(Struct.map(Schema.optionalKey))),
  lights: Schema.optionalKey(Lights.mapFields(Struct.map(Schema.optionalKey))),
  globals: Schema.optionalKey(Globals.mapFields(Struct.map(Schema.optionalKey))),
  sky: Schema.optionalKey(Sky.mapFields(Struct.map(Schema.optionalKey))),
  clouds: Schema.optionalKey(Clouds.mapFields(Struct.map(Schema.optionalKey))),
});
export type Change = typeof Change.Type;

/** `environment` with `change` applied. */
export const apply = (environment: Environment, change: Change): Environment => ({
  lightmap: { ...environment.lightmap, ...change.lightmap },
  fog: { ...environment.fog, ...change.fog },
  shades: { ...environment.shades, ...change.shades },
  lights: { ...environment.lights, ...change.lights },
  globals: { ...environment.globals, ...change.globals },
  sky: { ...environment.sky, ...change.sky },
  clouds: { ...environment.clouds, ...change.clouds },
});

/** The fields of `next` that differ from `previous`, everything when there is none. */
export const change = (previous: Environment | undefined, next: Environment): Change => {
  const differing = <A extends object>(before: A | undefined, after: A): Partial<A> | undefined => {
    const fields = Object.entries(after).filter(([name, value]) => before === undefined || JSON.stringify(before[name as keyof A]) !== JSON.stringify(value));
    return fields.length === 0 ? undefined : (Object.fromEntries(fields) as Partial<A>);
  };
  const lightmap = differing(previous?.lightmap, next.lightmap), fog = differing(previous?.fog, next.fog), shades = differing(previous?.shades, next.shades);
  const lights = differing(previous?.lights, next.lights), globals = differing(previous?.globals, next.globals), sky = differing(previous?.sky, next.sky);
  const clouds = differing(previous?.clouds, next.clouds);
  return { ...(lightmap && { lightmap }), ...(fog && { fog }), ...(shades && { shades }), ...(lights && { lights }), ...(globals && { globals }), ...(sky && { sky }), ...(clouds && { clouds }) };
};

/**
 * The overworld at noon in clear weather with brightness at its default, as a 26.3 client reports
 * it (`scene.e2e.ts` prints what it reads), at 12 chunks render distance and without the flicker
 * of block light. For pages without a client, like the block gallery.
 */
export const noon: Environment = {
  lightmap: {
    skyFactor: 1,
    blockFactor: 1.4,
    nightVisionFactor: 0,
    darknessScale: 0,
    bossOverlayDarkening: 0,
    brightness: 0.5,
    blockLightTint: [1, 0.8470588326454163, 0.5490196347236633],
    skyLightColor: [1, 1, 1],
    ambientColor: [0.03921568766236305, 0.03921568766236305, 0.03921568766236305],
    nightVisionColor: [0.6000000238418579, 0.6000000238418579, 0.6000000238418579],
  },
  fog: {
    color: [0.6867868900299072, 0.8020371794700623, 1, 1],
    environmentalStart: 0,
    environmentalEnd: 1024,
    // `FogRenderer.setupFog`: the last tenth of the render distance, at least 4 and at most 64 blocks.
    renderDistanceStart: 172.8,
    renderDistanceEnd: 192,
    skyEnd: 192,
    cloudEnd: 2048,
  },
  shades: { down: 0.5, up: 1, north: 0.8, south: 0.8, west: 0.6, east: 0.6 },
  lights: { light0: [0.16169041395187378, 0.8084520697593689, -0.5659164190292358], light1: [-0.16169041395187378, 0.8084520697593689, 0.5659164190292358] },
  globals: { glintAlpha: 0.75 },
  sky: {
    skybox: "OVERWORLD",
    sunAngle: 0.01066625490784645,
    moonAngle: 3.15225887298584,
    starAngle: 0.01066625490784645,
    rainBrightness: 1,
    starBrightness: 0,
    sunriseColor: [1, 0.8980392217636108, 0.20000000298023224, 0],
    moon: "moon/full_moon",
    skyColor: [0.47058823704719543, 0.6549019813537598, 1],
    darkDisc: false,
  },
  // The client's clouds at noon, but none until a client says it draws them.
  clouds: { color: 0xccffffff, height: 192.3300018310547, status: "OFF", range: 128 },
};

const f = Math.fround;

/**
 * The 16 x 16 lightmap, RGBA, as `lightmap.fsh` renders it into the client's RGBA8 texture: block
 * light along x, sky light along y. Single-precision arithmetic, like the GPU.
 */
export const lightmap = (state: Lightmap): Uint8Array => {
  const out = new Uint8Array(16 * 16 * 4);
  const brightness = (level: number) => f(level / f(4 - f(3 * level)));
  const parabolic = (level: number) => f(f(f(2 * level) - 1) * f(f(2 * level) - 1));
  const mix = (a: number, b: number, t: number) => f(a + f(f(b - a) * t));
  for (let sky = 0; sky < 16; sky++) {
    for (let block = 0; block < 16; block++) {
      // The fragment at texel center (block + 0.5) / 16: floor(texCoord * 16) / 15.
      const blockLevel = f(block / 15), skyLevel = f(sky / 15);
      const blockBrightness = f(brightness(blockLevel) * f(state.blockFactor));
      const skyBrightness = f(brightness(skyLevel) * f(state.skyFactor));
      const color = [0, 1, 2].map((channel) => {
        const nightVision = f(f(state.nightVisionColor[channel]!) * f(state.nightVisionFactor));
        let value = Math.max(f(state.ambientColor[channel]!), nightVision);
        value = f(value + f(f(state.skyLightColor[channel]!) * skyBrightness));
        const blockLightColor = mix(f(state.blockLightTint[channel]!), 1, f(f(0.9) * parabolic(blockLevel)));
        value = f(value + f(blockLightColor * blockBrightness));
        value = mix(value, f(value * f([0.7, 0.6, 0.6][channel]!)), f(state.bossOverlayDarkening));
        value = f(value - f(state.darknessScale));
        return Math.min(1, Math.max(0, value));
      });
      const max = Math.max(color[0]!, color[1]!, color[2]!);
      const inverted = f(1 - max);
      const scaled = f(1 - f(f(f(inverted * inverted) * inverted) * inverted));
      const at = (sky * 16 + block) * 4;
      for (let channel = 0; channel < 3; channel++) {
        const notGamma = max === 0 ? 0 : f(color[channel]! * f(scaled / max));
        out[at + channel] = Math.round(mix(color[channel]!, notGamma, f(state.brightness)) * 255);
      }
      out[at + 3] = 255;
    }
  }
  return out;
};
