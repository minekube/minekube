/// <reference types="@minekube/minecraft-types" />
import { Bundle, Mount } from "@minekube/runtime";
import { Context, Effect, type Scope } from "effect";
import { dual } from "effect/Function";
import { Component, type View } from "effect/ui";
import type { ClientHost } from "./host.ts";
import { MinecraftClient } from "./MinecraftClient.ts";

/**
 * Defines a client bundle from an Effect program, run once per revision on the client thread.
 * Everything it acquires in its Scope is released when the revision stops.
 */
export const make = <E>(program: Effect.Effect<unknown, E, MinecraftClient | Scope.Scope>): Bundle.Bundle<"client"> =>
  Bundle.make((host: ClientHost) => Context.make(MinecraftClient, MinecraftClient.of({ host, minecraft: host.getClient() })), program);

/** The client vocabulary: what a bundle adds to its host-free logic in a client. Its host marker is `MinecraftClient`. */
export interface Elements extends View.Elements {
  readonly Tags: {};
  readonly Host: MinecraftClient;
}

export const vocabulary: View.Vocabulary<Elements> = { name: "Client", tags: {} };

/** The vocabulary's `Component.withElements`, which mounting a Client component goes through. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- its signature is effect/ui's `Component.Define`, not ours to give a data-last form
const define: Component.Define<Elements> = Component.withElements(vocabulary);

/**
 * `Html.component` for Client: finishes a `Component.define(...).logic(...)` with client subscriptions in `make`,
 * `Client.component(logic).make({ subscriptions: () => [...] })`. Nothing is drawn, so `view` is optional.
 */
export const component = Mount.hosted(define);

/**
 * Mounts an Effect UI component as the bundle, recorded to `minekube/recordings/<bundle>` in the
 * client's game directory, and restarted from `init` when it fails, as games are on a server.
 */
export const mount: {
  <Props>(props: Props): <Events, R>(root: Component.Mountable<Props, Events, R>) => Effect.Effect<never, never, Mount.Requires<R> | MinecraftClient>;
  <Props, Events, R>(root: Component.Mountable<Props, Events, R>, props: Props): Effect.Effect<never, never, Mount.Requires<R> | MinecraftClient>;
} = dual(2, <Props, Events, R>(root: Component.Mountable<Props, Events, R>, props: Props): Effect.Effect<never, never, Mount.Requires<R> | MinecraftClient> =>
  Effect.gen(function* () {
    const { host, minecraft } = yield* MinecraftClient;
    return yield* Mount.mount({
      define,
      elements: vocabulary.name,
      component: root,
      props,
      host,
      recordings: minecraft.gameDirectory.toPath().resolve("minekube/recordings"),
      wireHost: "native",
    });
  }));
