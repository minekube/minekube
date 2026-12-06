import { onWall } from "../src/BrowserWall.ts";
import { button } from "../src/page.ts";
import { act } from "./act.ts";

// Clicks the test page's button.
export default act("click", onWall(button));
