import type * as Minecraft from "../scene/Minecraft.ts";

// Minekube's look, as the website has it (apps/platform/website/src/styles/global.css, dark): one ground, one ink, Minekube
// orange as the only accent, and the logo with the wordmark beside it, never "minekube" in black.

/** The colors, as `#rrggbb` for text and 0xAARRGGBB for backgrounds. */
export const colors = {
  /** Text, on the ground. */
  ink: "#ededed",
  /** Text that steps back. */
  muted: "#a1a1a1",
  /** The accent: links, commands, the one thing to look at. */
  orange: "#ff9800",
  /** The ground behind it all. */
  ground: 0xff141414,
} as const;

/** Where a panel stands: its middle, and the yaw it faces (0 south, 90 west, 180 north, 270 east). */
export interface Placement {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly yaw: number;
}

/**
 * The logo and the wordmark on a panel of the ground's color, as the website's header shows them: `size` is the
 * logo's height in blocks (3 by default), and the panel is as wide as both. `logo` is the image, a `data:` URL.
 */
export const brandPanel = <Msg, P extends Minecraft.Platform>(
  h: Minecraft.H<Msg, P>,
  options: { readonly at: Placement; readonly logo: string; readonly size?: number },
) => {
  const { at } = options;
  const size = options.size ?? 3;
  const width = size * 4;
  // Along the panel, to the viewer's right, and out of it, toward the viewer.
  const radians = (at.yaw * Math.PI) / 180;
  const right = { x: Math.cos(radians), z: Math.sin(radians) };
  const out = { x: -Math.sin(radians), z: Math.cos(radians) };
  const along = (offset: number, front: number) => ({ x: at.x + right.x * offset + out.x * front, z: at.z + right.z * offset + out.z * front });
  const logo = along(-width / 2 + size / 2 + size * 0.25, 0);
  const word = along(size * 0.9, 0.05);
  const back = along(0, -0.06);
  return [
    h.blockDisplay.at(back.x, at.y, back.z).facing(at.yaw).block("minecraft:black_concrete").brightness(15, 15)
      .transform({ translation: { x: -width / 2, y: -(size + 1) / 2, z: 0 }, scale: { x: width, y: size + 1, z: 0.05 } }),
    h.picture.at(logo.x, at.y, logo.z).facing(at.yaw).size(size, size).image(options.logo),
    h.textDisplay.at(word.x, at.y - size * 0.32, word.z).facing(at.yaw).scale(size * 2.6).background(0).brightness(15, 15)
      .children(h.span.color(colors.ink).bold().children("Minekube")),
  ];
};
