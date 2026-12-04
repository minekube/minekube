/// <reference types="@minekube/minecraft" />
import { Bundle, type Host, Mount } from "@minekube/runtime";
import { Context, Effect, type Scope } from "effect";
import { Component, type Renderer, type View } from "effect/ui";

/** `com.minekube.client.runtime.ClientHost`: what the client runtime adds next to the client's own API. */
export interface ClientHost extends Host {
  getClient(): net.minecraft.client.Minecraft;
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
export const component: Component.Define<Elements> = Component.withElements(vocabulary);

/**
 * Mounts an Effect UI component as the bundle, recorded to `minekube/recordings/<bundle>` in the
 * client's game directory, and restarted from `init` when it fails, as games are on a server.
 */
export const mount = <Props, Events, R>(
  root: Component.Mountable<Props, Events, R>,
  props: Props,
): Effect.Effect<never, never, Exclude<R, Renderer.Renderer> | Client> =>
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
  });
