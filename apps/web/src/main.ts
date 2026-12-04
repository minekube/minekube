import "./style.css";
import { Effect, Layer } from "effect";
import { BrowserHost } from "effect/ui/html";
import { Blocks } from "./Blocks.ts";
import { Home } from "./Home.ts";
import { Watch } from "./Watch.ts";

const root = document.getElementById("app");
if (!root) throw new Error("Missing #app mount point");

const mount = location.pathname === "/blocks" ? BrowserHost.mount(Blocks, {}, root)
  : location.pathname === "/watch" ? BrowserHost.mount(Watch, {}, root)
  : BrowserHost.mount(Home, {}, root);
Effect.runFork(Layer.launch(mount));
