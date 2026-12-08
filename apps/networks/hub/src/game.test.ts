import { expect, test } from "bun:test";
import HubBundle from "./game.ts";

// The stack imports the hub's module to plan it, outside Vite: loading it runs nothing only Vite's build gives
// (`import.meta.glob`, `?raw` imports), which the server reads once it runs.
test("the hub's module loads outside Vite, as its stack plans it", () => {
  expect(HubBundle).toBeFunction();
});
