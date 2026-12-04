/// <reference types="@minekube/minecraft" />
import { Bundle, type Host } from "@minekube/runtime";
import { Context, type Effect, type Scope } from "effect";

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
