import { BrowserHost } from "@effect/ui/html";
import { Effect, Layer } from "effect";
import { Home } from "./Home.ts";

const root = document.getElementById("app");
if (!root) throw new Error("Missing #app mount point");

Layer.launch(BrowserHost.mount(Home, {}, root)).pipe(Effect.runFork);
