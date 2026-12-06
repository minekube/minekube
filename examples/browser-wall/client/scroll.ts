import { height, pagePixelsPerTile, width } from "../src/BrowserWall.ts";
import { rows } from "../src/page.ts";
import { act } from "./act.ts";

// Scrolls the test page's list one step down.
export default act("scroll", { x: width / 2, y: (rows.list * pagePixelsPerTile + height) / 2 });
