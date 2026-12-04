import { Effect, Layer } from "effect";
import { BrowserHost } from "effect/ui/html";
import { Home } from "./Home.ts";

const root = document.getElementById("app");
if (!root) throw new Error("Missing #app mount point");

const showReplay = new URLSearchParams(location.search).get("view") === "replay";
const page = showReplay
  ? Effect.promise(() => import("./ReplayViewer.ts")).pipe(
    Effect.flatMap(({ ReplayViewer }) => Layer.launch(BrowserHost.mount(ReplayViewer, {}, root))),
  )
  : Layer.launch(BrowserHost.mount(Home, {}, root));

Effect.runFork(page);
