/// <reference types="@minekube/minecraft" />
import { Bundle, type Host, Mount, type Subscription } from "@minekube/runtime";
import { Context, Effect, type Scope } from "effect";
import { dual } from "effect/Function";
import { Component, type View } from "effect/ui";

/** `com.minekube.client.runtime.ClientHost`: what the client runtime adds next to the client's own API. */
export interface ClientHost extends Host {
  getClient(): net.minecraft.client.Minecraft;
  /**
   * Calls `listener` at the end of every client tick with the sections the client marked to be
   * drawn again since the last one (block, light and chunk changes), as `x, y, z` triples, when
   * there were any. The world already reflects the changes.
   */
  onSectionsChanged(listener: (sections: JavaArray<number>) => void): Subscription;
}

/** The Minecraft client a bundle runs in, with its full API typed from the client jar. */
export class Client extends Context.Service<Client, {
  readonly minecraft: net.minecraft.client.Minecraft;
  readonly host: ClientHost;
}>()("@minekube/client/Client") {}

/**
 * Defines a client bundle from an Effect program, run once per revision on the client thread.
 * Everything it acquires in its Scope is released when the revision stops.
 */
export const make = <E>(program: Effect.Effect<unknown, E, Client | Scope.Scope>): Bundle.Bundle =>
  Bundle.make((host: ClientHost) => Context.make(Client, Client.of({ host, minecraft: host.getClient() })), program);

/** The client vocabulary: what a bundle adds to its host-free logic in a client. Its host marker is `Client`. */
export interface Elements extends View.Elements {
  readonly Tags: {};
  readonly Host: Client;
}

export const vocabulary: View.Vocabulary<Elements> = { name: "MinecraftClient", tags: {} };

/** `Minecraft.component` for clients: finish a `Component.define(...).logic(...)` with client Commands. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- its signature is effect/ui's `Component.Define`, not ours to give a data-last form
export const component: Component.Define<Elements> = Component.withElements(vocabulary);

/**
 * Mounts an Effect UI component as the bundle, recorded to `minekube/recordings/<bundle>` in the
 * client's game directory, and restarted from `init` when it fails, as games are on a server.
 */
export const mount: {
  <Props>(props: Props): <Events, R>(root: Component.Mountable<Props, Events, R>) => Effect.Effect<never, never, Mount.Requires<R> | Client>;
  <Props, Events, R>(root: Component.Mountable<Props, Events, R>, props: Props): Effect.Effect<never, never, Mount.Requires<R> | Client>;
} = dual(2, <Props, Events, R>(root: Component.Mountable<Props, Events, R>, props: Props): Effect.Effect<never, never, Mount.Requires<R> | Client> =>
  Effect.gen(function* () {
    const { host, minecraft } = yield* Client;
    return yield* Mount.mount({
      define: component,
      elements: vocabulary.name,
      component: root,
      props,
      host,
      recordings: minecraft.gameDirectory.toPath().resolve("minekube/recordings"),
      wireHost: "native",
    });
  }));
