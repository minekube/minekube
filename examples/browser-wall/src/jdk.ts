/**
 * The JDK classes the wall calls that the generated types leave out (image decoding, drawing and pixel arrays), as GraalJS
 * gives them. `ImageIO.read` declares `IOException`, so it is marked for `Jvm.attempt` like a generated method.
 */
export interface IntArray {
  readonly length: number;
}

/** A `java.awt.image.BufferedImage`, which `MapCanvas.drawImage` takes as a `java.awt.Image`. */
export interface BufferedImage {
  /** The generated types know only its supertype's name. */
  readonly __opaque?: "java.awt.Image";
  getWidth(): number;
  getHeight(): number;
  getSubimage(x: number, y: number, width: number, height: number): BufferedImage;
  getRGB(x: number, y: number, width: number, height: number, into: null, offset: number, scan: number): IntArray;
  createGraphics(): Graphics2D;
}

export interface Graphics2D {
  setColor(color: java.awt.Color): void;
  fillRect(x: number, y: number, width: number, height: number): void;
  drawImage(image: BufferedImage, x: number, y: number, observer: null): boolean;
  /** Draws `image` stretched to `width` by `height`, pixel by pixel unless rendering hints say otherwise. */
  drawImage(image: BufferedImage, x: number, y: number, width: number, height: number, observer: null): boolean;
  fillRoundRect(x: number, y: number, width: number, height: number, arcWidth: number, arcHeight: number): void;
  drawLine(x1: number, y1: number, x2: number, y2: number): void;
  drawArc(x: number, y: number, width: number, height: number, startAngle: number, arcAngle: number): void;
  fillPolygon(xPoints: ReadonlyArray<number>, yPoints: ReadonlyArray<number>, nPoints: number): void;
  drawString(text: string, x: number, y: number): void;
  setFont(font: Font): void;
  getFontMetrics(): { stringWidth(text: string): number; getAscent(): number; getDescent(): number };
  setStroke(stroke: unknown): void;
  setRenderingHint(key: unknown, value: unknown): void;
  clipRect(x: number, y: number, width: number, height: number): void;
  dispose(): void;
}

export interface Font {
  readonly __opaque?: "java.awt.Font";
}

interface IOException {
  readonly __opaque?: "java.io.IOException";
}

interface ImageIOClass {
  read(this: Guarded, input: unknown): Throws<BufferedImage | null, IOException>;
}

declare const Java: {
  type(className: "javax.imageio.ImageIO"): ImageIOClass;
  type(className: "java.util.Base64"): { getDecoder(): { decode(base64: string): unknown } };
  type(className: "java.io.ByteArrayInputStream"): new (bytes: unknown) => unknown;
  type(className: "java.util.Arrays"): { equals(a: IntArray, b: IntArray): boolean };
  type(className: "java.awt.image.BufferedImage"): { readonly TYPE_INT_RGB: number; new (width: number, height: number, type: number): BufferedImage };
  type(className: "java.awt.Color"): { new (rgb: number): java.awt.Color; HSBtoRGB(hue: number, saturation: number, brightness: number): number };
  type(className: "java.awt.Font"): { readonly PLAIN: number; readonly BOLD: number; new (name: string, style: number, size: number): Font };
  type(className: "java.awt.BasicStroke"): { readonly CAP_ROUND: number; readonly JOIN_ROUND: number; new (width: number, cap: number, join: number): unknown };
  type(className: "java.awt.RenderingHints"): {
    readonly KEY_ANTIALIASING: unknown;
    readonly VALUE_ANTIALIAS_ON: unknown;
    readonly KEY_TEXT_ANTIALIASING: unknown;
    readonly VALUE_TEXT_ANTIALIAS_ON: unknown;
  };
};

export const ImageIO = Java.type("javax.imageio.ImageIO");
export const Base64 = Java.type("java.util.Base64");
export const ByteArrayInputStream = Java.type("java.io.ByteArrayInputStream");
export const Arrays = Java.type("java.util.Arrays");
export const BufferedImage = Java.type("java.awt.image.BufferedImage");
export const Color = Java.type("java.awt.Color");
export const Font = Java.type("java.awt.Font");
export const BasicStroke = Java.type("java.awt.BasicStroke");
export const RenderingHints = Java.type("java.awt.RenderingHints");
