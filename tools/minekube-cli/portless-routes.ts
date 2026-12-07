/**
 * Registers or removes routes of portless's in a process of its own: its `RouteStore` waits for the lock on the routes
 * file with `Atomics.wait`, up to 15 s, which would hold the event loop of `mk dev` and freeze its terminal. `mk` runs
 * this with a deadline, and kills it past that.
 *
 *     bun portless-routes.ts register <state> <owner pid> <port> <hostname>...
 *     bun portless-routes.ts remove <state> <owner pid> <hostname>...
 */
import { BunRuntime } from "@effect/platform-bun";
import { Console, Effect, Schema } from "effect";
import { RouteStore } from "portless";

class RouteFailed extends Schema.TaggedError<RouteFailed, { readonly brand: unique symbol }>()("RouteFailed", { reason: Schema.String }) {
  override get message() {
    return this.reason;
  }
}

const reasonOf = (error: unknown) => RouteFailed.make({ reason: error instanceof Error ? error.message : globalThis.String(error) });

const [operation, state, owner, ...rest] = process.argv.slice(2);

const main = Effect.gen(function* () {
  if (state === undefined || owner === undefined) return yield* RouteFailed.make({ reason: "usage: register|remove <state> <owner pid> ..." });
  const store = new RouteStore(state);
  const pid = Number.parseInt(owner, 10);
  if (operation === "register") {
    const [port, ...hostnames] = rest;
    return yield* Effect.tryPromise({ try: () => store.register({ hostnames, pid, port: Number.parseInt(port ?? "", 10) }), catch: reasonOf });
  }
  if (operation === "remove") return yield* Effect.try({ try: () => store.remove(rest, pid), catch: reasonOf });
  return yield* RouteFailed.make({ reason: `no operation ${operation}` });
}).pipe(Effect.tapError((error) => Console.error(error.message)));

BunRuntime.runMain(main);
