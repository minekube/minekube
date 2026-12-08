/**
 * `ServerToken` as a stack plans it: `Minekube.ServerToken(worker)` in a bundle's program is a binding, and
 * `ServerTokenInstance` is the Layer that answers it. At plan it records the Worker's URL (an output of the stack: it is
 * known once the Worker exists) into the environment the bundle ships with, and runs nothing: what it gives the program
 * is a placeholder the plan never uses. The server's half is `ServerTokenOnServer.ts`.
 */
import * as Binding from "alchemy/Binding";
import * as Output from "alchemy/Output";
import { CurrentRuntimeContext } from "alchemy/RuntimeContext";
import { StackContext } from "alchemy/StackContext";
import { Effect, Layer, Option } from "effect";
import { type ServerEndpoint, type ServerToken as Contract, TokenUnavailable, workerUrlKey } from "./Bindings.ts";

/** Where a plan puts the URL of the Worker it has not made yet: no program reads it before a server runs. */
const planUrl = "http://plan.invalid";

/** The binding, as a stack plans it. */
export type ServerToken = Contract;
export const ServerToken = Binding.Service<Contract>("Minekube.ServerToken");

/** `ServerToken` for a bundle's program: at plan, the Worker's URL goes into the bundle's environment. */
export const ServerTokenInstance = Layer.succeed(ServerToken, Effect.fn(function* (worker) {
  const context = yield* CurrentRuntimeContext;
  const stackOption = yield* Effect.serviceOption(StackContext);
  const stack = Option.getOrUndefined(stackOption);
  if (context === undefined || stack === undefined) return yield* Effect.die("Minekube.ServerToken binds a Worker to a bundle: ask for it in the bundle's program");
  const declared = stack.resources[worker.LogicalId];
  if (declared === undefined) return yield* Effect.die(`Minekube.ServerToken: the Worker ${worker.LogicalId} is not in the stack yet: declare it (yield it) before the bundle that reaches it`);
  // The Worker's URL is an output of the stack: known once the Worker exists, and what a bundle's environment holds then.
  // A resource answers any attribute with its output (that is how `worker.url` reads in a stack).
  const url: unknown = Reflect.get(declared, "url");
  if (!Output.isOutput(url)) return yield* Effect.die(`Minekube.ServerToken: ${worker.LogicalId} is no Worker of the stack: it has no url`);
  yield* context.set(workerUrlKey(worker.LogicalId), url);
  return { url: planUrl, token: Effect.fail(TokenUnavailable.make({ reason: "a token is made on a server, not while a stack plans" })) } satisfies ServerEndpoint;
}));
