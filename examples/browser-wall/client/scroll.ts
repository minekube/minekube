import { height, onWall, pagePixelsPerTile, width } from "../src/BrowserWall.ts";
import { rows } from "../src/page.ts";
import { act } from "./act.ts";

// Scrolls the test page's list one step down.
export default act("scroll", onWall({ x: width / 2, y: (rows.list * pagePixelsPerTile + height) / 2 }));
