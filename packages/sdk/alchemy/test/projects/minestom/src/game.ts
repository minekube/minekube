import * as Minekube from "@minekube/alchemy";
import { ServerHost } from "alchemy/Runtime/ServerHost";
import { Config, Effect } from "effect";

/** What the game says it is: change this line and save, and the running server swaps the new build in. */
const version = "one";

const program = Effect.gen(function* () {
  const host = yield* ServerHost;
  const greeting = yield* Config.String("GREETING").pipe(Config.withDefault("hello"));
  yield* host.run(Effect.scoped(Effect.gen(function* () {
    yield* Effect.acquireRelease(
      Effect.logInfo(`fixture ${version}: ${greeting}`),
      () => Effect.logInfo(`fixture ${version}: released`),
    );
    return yield* Effect.never;
  })));
});

export default class FixtureMinestom extends Minekube.Minestom.Bundle<FixtureMinestom>()("game", { main: import.meta.url, env: { GREETING: "hello from the stack" } }, program) {}
