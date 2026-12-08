import * as Minekube from "@minekube/alchemy";
import { ServerHost } from "alchemy/Runtime/ServerHost";
import { Effect } from "effect";
import { kitesurf, wall } from "./Wall.ts";

const program = Effect.gen(function* () {
  const host = yield* ServerHost;
  yield* host.run(wall(kitesurf));
});

/** The browser wall, on any Paper server: alchemy.run.ts places it. */
export default class BrowserWallBundle extends Minekube.Paper.Bundle<BrowserWallBundle>()("browser-wall", { main: import.meta.url }, program) {}
