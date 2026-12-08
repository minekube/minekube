import { String } from "effect";

// Pictures on the JVM: an image from a `data:` URL, decoded by the JDK (ImageIO, Java 2D) and scaled to the pixels
// of the maps that show it. The types of Minestom cover Minestom and Adventure only, so the JDK classes this calls
// are declared here, as GraalJS gives them.

interface BufferedImage {
  getWidth(): number;
  getHeight(): number;
  getRGB(x: number, y: number, width: number, height: number, out: null, offset: number, scan: number): ArrayLike<number>;
  createGraphics(): Graphics2D;
}

interface Graphics2D {
  setRenderingHint(key: unknown, value: unknown): void;
  drawImage(image: BufferedImage, x: number, y: number, width: number, height: number, observer: null): boolean;
  dispose(): void;
}

declare const Java: {
  type(className: "java.lang.System"): { setProperty(key: string, value: string): string | null };
  type(className: "java.util.Base64"): { getDecoder(): { decode(text: string): unknown } };
  type(className: "java.io.ByteArrayInputStream"): new(bytes: unknown) => unknown;
  type(className: "javax.imageio.ImageIO"): { read(input: unknown): BufferedImage | null };
  type(className: "java.awt.image.BufferedImage"): { new(width: number, height: number, type: number): BufferedImage; readonly TYPE_INT_ARGB: number };
  type(className: "java.awt.RenderingHints"): {
    readonly KEY_INTERPOLATION: unknown;
    readonly VALUE_INTERPOLATION_BICUBIC: unknown;
    readonly KEY_RENDERING: unknown;
    readonly VALUE_RENDER_QUALITY: unknown;
  };
};

// Java 2D without a display: on a desktop it would otherwise show the server in the Dock.
const System = Java.type("java.lang.System");
System.setProperty("java.awt.headless", "true");

const Base64 = Java.type("java.util.Base64");
const ByteArrayInputStream = Java.type("java.io.ByteArrayInputStream");
const ImageIO = Java.type("javax.imageio.ImageIO");
const BufferedImageClass = Java.type("java.awt.image.BufferedImage");
const RenderingHints = Java.type("java.awt.RenderingHints");

/** The pixels of an image, 0xAARRGGBB, row by row. */
export interface Pixels {
  readonly width: number;
  readonly height: number;
  readonly argb: ArrayLike<number>;
}

/**
 * The image in the `data:` URL `url` (base64, a PNG or JPEG), scaled to `width` by `height` pixels; undefined for
 * anything else.
 */
export const decode = (url: string, width: number, height: number): Pixels | undefined => {
  const [head, data] = String.split(url, ",");
  if (!String.startsWith("data:")(head) || !String.endsWith(";base64")(head) || data === undefined) return undefined;
  const source = ImageIO.read(new ByteArrayInputStream(Base64.getDecoder().decode(data)));
  if (source === null) return undefined;
  const scaled = new BufferedImageClass(width, height, BufferedImageClass.TYPE_INT_ARGB);
  const graphics = scaled.createGraphics();
  graphics.setRenderingHint(RenderingHints.KEY_INTERPOLATION, RenderingHints.VALUE_INTERPOLATION_BICUBIC);
  graphics.setRenderingHint(RenderingHints.KEY_RENDERING, RenderingHints.VALUE_RENDER_QUALITY);
  graphics.drawImage(source, 0, 0, width, height, null);
  graphics.dispose();
  return { width, height, argb: scaled.getRGB(0, 0, width, height, null, 0, width) };
};
