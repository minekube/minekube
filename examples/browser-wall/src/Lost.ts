import { String } from "effect";
import { grid, tileSize } from "./BrowserWall.ts";
import { BasicStroke, BufferedImage, Color, Font, RenderingHints } from "./jdk.ts";
import type { BufferedImage as Image, Graphics2D } from "./jdk.ts";

// What a viewer's wall shows once their page is gone: why, and what to do about it, in the toolbar's colours and
// big enough to read from the middle of the room. Drawn in Java2D at the maps' own resolution.

const background = new Color(0x202124);
const text = new Color(0xe8eaed);
const dim = new Color(0x9aa0a6);
const accent = new Color(0xf28b82);
const headingFont = new Font("SansSerif", Font.BOLD, 112);
const reasonFont = new Font("SansSerif", Font.PLAIN, 64);
const hintFont = new Font("SansSerif", Font.PLAIN, 56);

const width = grid.columns * tileSize;
const height = grid.rows * tileSize;

/** Draws `line` centred across the image with its baseline at `y`. */
const centred = (graphics: Graphics2D, line: string, y: number) =>
  graphics.drawString(line, Math.round((width - graphics.getFontMetrics().stringWidth(line)) / 2), y);

/** The whole wall, maps row by row from the top left, saying the page went away because of `reason`. */
export const draw = (reason: string): Image => {
  const image = new BufferedImage(width, height, BufferedImage.TYPE_INT_RGB);
  const graphics = image.createGraphics();
  graphics.setRenderingHint(RenderingHints.KEY_ANTIALIASING, RenderingHints.VALUE_ANTIALIAS_ON);
  graphics.setRenderingHint(RenderingHints.KEY_TEXT_ANTIALIASING, RenderingHints.VALUE_TEXT_ANTIALIAS_ON);
  graphics.setColor(background);
  graphics.fillRect(0, 0, width, height);

  // A broken-page sign above the text: a sheet with a corner folded down and a cross on it.
  const sheet = { x: width / 2 - 70, y: 220, width: 140, height: 180 };
  graphics.setColor(accent);
  graphics.fillRoundRect(sheet.x, sheet.y, sheet.width, sheet.height, 24, 24);
  graphics.setColor(background);
  graphics.fillPolygon([sheet.x + sheet.width - 48, sheet.x + sheet.width + 1, sheet.x + sheet.width + 1], [sheet.y - 1, sheet.y - 1, sheet.y + 48], 3);
  graphics.setStroke(new BasicStroke(14, BasicStroke.CAP_ROUND, BasicStroke.JOIN_ROUND));
  const middle = { x: width / 2, y: sheet.y + 104 };
  graphics.drawLine(middle.x - 30, middle.y - 30, middle.x + 30, middle.y + 30);
  graphics.drawLine(middle.x - 30, middle.y + 30, middle.x + 30, middle.y - 30);

  graphics.setColor(text);
  graphics.setFont(headingFont);
  centred(graphics, "The page went away", 560);
  graphics.setFont(reasonFont);
  graphics.setColor(dim);
  centred(graphics, `${String.capitalize(reason)}.`, 680);
  graphics.setColor(text);
  graphics.setFont(hintFont);
  centred(graphics, "Left-click the wall to open it again.", 860);
  graphics.dispose();
  return image;
};
