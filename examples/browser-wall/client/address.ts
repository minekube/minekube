import { toolbar } from "../src/BrowserWall.ts";
import { act } from "./act.ts";

// Clicks the toolbar's address field, which asks for an address.
export default act("click", { x: toolbar.address.x + toolbar.address.width / 2, y: (toolbar.tabs + toolbar.height) / 2 });
