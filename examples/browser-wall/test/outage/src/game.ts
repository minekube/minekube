// The browser wall with its pages in a Kitesurf of the outage test's own (`outage.e2e.ts`), which the test stops
// and starts again: the game as players get it, only its browser elsewhere.
import { make } from "../../../src/game.ts";

export default make("ws://127.0.0.1:8788/devtools/browser");
