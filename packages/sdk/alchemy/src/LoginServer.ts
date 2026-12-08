/**
 * `LoginServer` as a stack plans it: `Minekube.LoginServerToken` provides the Minekube API as the bundle's login server
 * (`Bindings.ts` has the contract). At plan it records into the environment the bundle ships with which API the stack
 * calls and how a player logs in there, and runs nothing; the server's half (`LoginServerOnServer.ts`) signs in as the
 * server itself. Whether the API lets this server issue login codes is the API's to say, by the rules it trusts: nothing
 * here decides it, and a server it does not let in is refused by the API when it asks.
 */
import { CurrentRuntimeContext } from "alchemy/RuntimeContext";
import * as Output from "alchemy/Output";
import { Effect, Layer, Option } from "effect";
import { MinekubeApi } from "./Api.ts";
import { LoginServer, loginKeys } from "./Bindings.ts";
import { builtForApi } from "./ReleasedApi.ts";

/** What a player types before the code: `mk login`, naming the API unless it is the one mk was built for. */
const commandFor = (api: string) => (Option.contains(builtForApi, api) ? "mk login --code" : `mk login --api ${api} --code`);

/** `LoginServer` for a bundle's program: at plan, the stack's API and the command for it go into the bundle's environment. */
export const LoginServerToken = Layer.effect(LoginServer, Effect.gen(function* () {
  const context = yield* CurrentRuntimeContext;
  const api = yield* Effect.serviceOption(MinekubeApi);
  if (context === undefined || Option.isNone(api)) {
    return yield* Effect.die("Minekube.LoginServerToken gives a bundle the stack's Minekube API: ask for it in the bundle's program, in a stack with Minekube.providers()");
  }
  yield* context.set(loginKeys.api, Output.literal(api.value.url));
  yield* context.set(loginKeys.command, Output.literal(commandFor(api.value.url)));
  // Nothing calls the API while a stack plans.
  return LoginServer.of({ api: Effect.die("the Minekube API is called on a server, not while a stack plans"), command: () => "" });
}));
