import { toolbar } from "../src/BrowserWall.ts";
import { act } from "./act.ts";

// Clicks the toolbar's forward button.
export default act("click", { x: toolbar.forward.x + toolbar.forward.width / 2, y: (toolbar.tabs + toolbar.height) / 2 });
