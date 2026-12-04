import "./style.css";
import { Effect, Layer } from "effect";
import { BrowserHost } from "effect/ui/html";
import { Blocks } from "./Blocks.ts";
import { Home } from "./Home.ts";

const root = document.getElementById("app");
if (!root) throw new Error("Missing #app mount point");

Effect.runFork(Layer.launch(location.pathname === "/blocks" ? BrowserHost.mount(Blocks, {}, root) : BrowserHost.mount(Home, {}, root)));
