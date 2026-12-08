import * as Minekube from "@minekube/alchemy";
import { PaperServer } from "@minekube/paper";
import { ServerHost } from "alchemy/Runtime/ServerHost";
import { Config, Effect } from "effect";

// The stack imports this module to plan it, where `Java.type` gives an inert class (@minekube/alchemy installs it), so
// the lookup stays at the top, as everywhere.
const Component = Java.type("net.kyori.adventure.text.Component");

/** What the game says it is: change this line and save, and the running server swaps the new build in. */
const version = "one";

const program = Effect.gen(function* () {
  const host = yield* ServerHost;
  const greeting = yield* Config.String("GREETING").pipe(Config.withDefault("hello"));
  yield* host.run(Effect.scoped(Effect.gen(function* () {
    const { server } = yield* PaperServer;
    yield* Effect.acquireRelease(
      Effect.logInfo(`fixture ${version}: ${greeting} on ${server.getName()}`),
      () => Effect.logInfo(`fixture ${version}: released`),
    );
    server.broadcast(Component.text(`fixture ${version}: ${greeting}`));
    return yield* Effect.never;
  })));
});

export default class FixturePaper extends Minekube.Paper.Bundle<FixturePaper>()("game", { main: import.meta.url, env: { GREETING: "hello from the stack" } }, program) {}
