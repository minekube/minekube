import "./style.css";
import { Effect, Layer } from "effect";
import { BrowserHost } from "effect/ui/html";

const root = document.getElementById("app");
if (root === null) throw new Error("Missing #app mount point");

// Each page loads its own code: the gallery and the world view need the renderer, the start page does not.
const mount = location.pathname === "/blocks"
  ? Effect.map(Effect.promise(() => import("./Blocks.ts")), ({ Blocks }) => BrowserHost.mount(Blocks, {}, root))
  : location.pathname === "/watch"
  ? Effect.map(Effect.promise(() => import("./Watch.ts")), ({ Watch }) => BrowserHost.mount(Watch, {}, root))
  : Effect.map(Effect.promise(() => import("./Home.ts")), ({ Home }) => BrowserHost.mount(Home, {}, root));
Effect.runFork(Effect.flatMap(mount, Layer.launch));
