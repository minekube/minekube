import { Array, String } from "effect";
import { scale, tileSize, toolbar, wall } from "./BrowserWall.ts";
import { BasicStroke, BufferedImage, Color, Font, RenderingHints } from "./jdk.ts";
import type { BufferedImage as Image, Graphics2D } from "./jdk.ts";

// The browser's toolbar, drawn in Java2D at the maps' own resolution: a tab with the page's title, and the address
// bar with back, forward, reload and the address. Where things are comes from `toolbar` in the rules, in wall
// pixels, so a press lands on what it shows.

/** What the toolbar shows: the page's title and address, and whether there is a page to go back or forward to. */
export interface State {
  readonly title: string;
  readonly address: string;
  readonly back: boolean;
  readonly forward: boolean;
}

const frame = new Color(0x202124);
const bar = new Color(0x35363a);
const field = new Color(0x202124);
const text = new Color(0xe8eaed);
const dim = new Color(0x6f7175);
const titleFont = new Font("SansSerif", Font.PLAIN, 22);
const addressFont = new Font("SansSerif", Font.PLAIN, 28);

/** `value` cut to fit `width` pixels in the graphics' font, with an ellipsis where it was cut. */
const fit = (graphics: Graphics2D, value: string, width: number) => {
  const metrics = graphics.getFontMetrics();
  if (metrics.stringWidth(value) <= width) return value;
  let end = value.length;
  while (end > 0 && metrics.stringWidth(`${String.slice(value, 0, end)}…`) > width) end--;
  return `${String.slice(value, 0, end)}…`;
};

/** Map pixels of a toolbar length, which is in wall pixels. */
const px = (wallPixels: number) => wallPixels * scale;

/** The toolbar as an image as wide as the wall and one map high. */
export const draw = (state: State): Image => {
  const image = new BufferedImage(px(wall.width), tileSize, BufferedImage.TYPE_INT_RGB);
  const graphics = image.createGraphics();
  graphics.setRenderingHint(RenderingHints.KEY_ANTIALIASING, RenderingHints.VALUE_ANTIALIAS_ON);
  graphics.setRenderingHint(RenderingHints.KEY_TEXT_ANTIALIASING, RenderingHints.VALUE_TEXT_ANTIALIAS_ON);
  graphics.setColor(frame);
  graphics.fillRect(0, 0, px(wall.width), tileSize);

  // The tab, rounded at the top, joined to the bar below it.
  const tab = { x: px(8), y: px(4), width: px(300), height: px(toolbar.tabs - 4) };
  graphics.setColor(bar);
  graphics.fillRoundRect(tab.x, tab.y, tab.width, tab.height + 20, 24, 24);
  graphics.setColor(text);
  graphics.setFont(titleFont);
  graphics.drawString(fit(graphics, state.title === "" ? state.address : state.title, tab.width - 40), tab.x + 20, tab.y + 26);

  // The bar with the buttons and the address field.
  const top = px(toolbar.tabs);
  const height = tileSize - top;
  const middle = top + height / 2;
  graphics.setColor(bar);
  graphics.fillRect(0, top, px(wall.width), height);
  graphics.setStroke(new BasicStroke(4, BasicStroke.CAP_ROUND, BasicStroke.JOIN_ROUND));
  const centre = (area: { readonly x: number; readonly width: number }) => px(area.x + area.width / 2);
  const arrow = (x: number, direction: 1 | -1, enabled: boolean) => {
    graphics.setColor(enabled ? text : dim);
    graphics.drawLine(x - 14 * direction, middle, x + 14 * direction, middle);
    graphics.drawLine(x - 14 * direction, middle, x - 2 * direction, middle - 12);
    graphics.drawLine(x - 14 * direction, middle, x - 2 * direction, middle + 12);
  };
  arrow(centre(toolbar.back), 1, state.back);
  arrow(centre(toolbar.forward), -1, state.forward);
  // Reload: a circle open at the top right, its upper end an arrowhead pointing clockwise into the gap.
  const reload = centre(toolbar.reload);
  const radius = 12;
  const end = Math.PI / 3;
  const tip = { x: reload + radius * Math.cos(end), y: middle - radius * Math.sin(end) };
  const along = { x: Math.sin(end), y: Math.cos(end) };
  const out = { x: Math.cos(end), y: -Math.sin(end) };
  graphics.setColor(text);
  graphics.drawArc(reload - radius, middle - radius, radius * 2, radius * 2, 60, 290);
  // Java2D takes whole pixels here.
  graphics.fillPolygon(
    Array.map([tip.x + along.x * 9, tip.x + out.x * 8, tip.x - out.x * 8], Math.round),
    Array.map([tip.y + along.y * 9, tip.y + out.y * 8, tip.y - out.y * 8], Math.round),
    3,
  );

  const address = { x: px(toolbar.address.x), width: px(toolbar.address.width) };
  graphics.setColor(field);
  graphics.fillRoundRect(address.x, top + 10, address.width, height - 20, height - 20, height - 20);
  graphics.setColor(text);
  graphics.setFont(addressFont);
  graphics.drawString(fit(graphics, state.address, address.width - 64), address.x + 32, middle + 10);
  graphics.dispose();
  return image;
};
