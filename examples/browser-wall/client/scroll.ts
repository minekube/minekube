import { height, tileSize, width } from "../src/BrowserWall.ts";
import { act } from "./act.ts";

// Scrolls the test page's list one step down.
export default act("scroll", { x: width / 2, y: (tileSize + height) / 2 });
