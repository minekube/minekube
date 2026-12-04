import { Effect, Layer } from "effect";
import { BrowserHost } from "effect/ui/html";
import { Home } from "./Home.ts";

const root = document.getElementById("app");
if (!root) throw new Error("Missing #app mount point");

Effect.runFork(Layer.launch(BrowserHost.mount(Home, {}, root)));
