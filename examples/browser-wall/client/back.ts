import { toolbar } from "../src/BrowserWall.ts";
import { act } from "./act.ts";

// Clicks the toolbar's back button.
export default act("click", { x: toolbar.back.x + toolbar.back.width / 2, y: (toolbar.tabs + toolbar.height) / 2 });
