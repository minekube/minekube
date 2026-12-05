import { width } from "../src/BrowserWall.ts";
import { act } from "./act.ts";

// Clicks the test page's button.
export default act("click", { x: width / 2, y: 84 });
