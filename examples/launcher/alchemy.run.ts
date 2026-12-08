/**
 * The launcher as one stack: its network, a server and a canary server, and the game on them.
 *
 * What were two deploy targets are two stages of this stack: `alchemy deploy --stage prod` rolls the launcher out to
 * every server of the network launcher, `alchemy deploy --stage canary` to the servers labeled channel=canary only.
 * Any other stage, `dev_<user>` for `alchemy dev` among them, is a network of its own.
 */
import * as Minekube from "@minekube/alchemy";
import { Paper } from "@minekube/paper";
import * as Alchemy from "alchemy";
import { Effect } from "effect";
import Launcher from "./src/game.ts";

export default Alchemy.Stack(
  "launcher",
  { providers: Minekube.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const stage = yield* Alchemy.Stage;
    // The canary servers are the network's own, so both stages name it.
    const network = yield* Minekube.Network("Network", { name: stage === "prod" || stage === "canary" ? "launcher" : `launcher-${stage}` });
    // The Paper this Minekube release pins, which the dev server and packages/types/paper have too.
    const main = yield* Minekube.Instance("main", { network, spec: Paper.spec({ memoryMiB: 1024 }) });
    yield* Minekube.Route("Entry", { network: network.name, hostname: "@", to: main });
    yield* Minekube.Instance("canary", { network, spec: Paper.spec({ memoryMiB: 1024 }), labels: { channel: "canary" } });
    const launcher = yield* Minekube.Deployment("Launcher", { bundles: [yield* Launcher], network, on: stage === "canary" ? "channel=canary" : "*" });
    return { network: network.name, selector: launcher.selector, version: launcher.version };
  }),
);
