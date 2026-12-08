/**
 * `@minekube/alchemy` as a bundle sees it on the server: a game module declares itself with
 * `Minekube.Paper.Bundle<Self>()(name, props, program)`, and a bundle's build puts this module in place of the package
 * (a Vite alias), so neither Alchemy's engine nor anything of the stack ends up in the bundle. The class keeps its
 * program, which the generated entry runs with `serve` inside the platform's `make`.
 */
import { ServerHost } from "alchemy/Runtime/ServerHost";
import { Cause, Effect, Scope } from "effect";

export { LoginServer, loginAudience, TokenUnavailable } from "./Bindings.ts";
export { LoginServerToken } from "./LoginServerOnServer.ts";
export { ServerToken, ServerTokenInstance } from "./ServerTokenOnServer.ts";

/** A bundle class of one platform: what the server needs of it is its program. */
const bundleClass = <P extends string>(platform: P) =>
  <_Self>() =>
    <E, Req>(name: string, _props: unknown, program: Effect.Effect<unknown, E, Req>) =>
      class {
        static readonly bundle = name;
        static readonly platform = platform;
        static readonly program = program;
      };

export const Paper = { Bundle: bundleClass("paper") };
export const Minestom = { Bundle: bundleClass("minestom") };
export const Velocity = { Bundle: bundleClass("velocity") };

/**
 * Runs a bundle's program as the revision: `ServerHost.run` forks what the program registers into the revision's
 * scope, so it runs until the revision stops and a reload releases it, whatever it acquired.
 */
export const serve = <A, E, R>(program: Effect.Effect<A, E, R | ServerHost>): Effect.Effect<A, E, Exclude<R, ServerHost> | Scope.Scope> =>
  Effect.gen(function* () {
    const scope = yield* Scope.Scope;
    return yield* Effect.provideService(program, ServerHost, {
      run: (effect) =>
        Effect.asVoid(Effect.forkIn(
          Effect.catchCause(effect, (cause) => (Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.logError("A bundle's long-running part failed", cause))),
          scope,
        )),
    });
  });
