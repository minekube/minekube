/// <reference types="@minekube/velocity" />
import type { Host, Subscription } from "@minekube/runtime";

export type { Subscription };

/** When a listener runs among the others for the same event, as Velocity's `PostOrder` names it. */
export type PostOrder = "FIRST" | "EARLY" | "NORMAL" | "LATE" | "LAST";

/**
 * `com.minekube.network.runtime.NetworkHost`: what the Velocity runtime adds next to the proxy's own API.
 * Everything a bundle registers through it ends with the bundle's revision, and everything Velocity calls
 * back runs on the runtime's thread, the bundle's main thread.
 */
export interface NetworkHost extends Host {
  getProxy(): com.velocitypowered.api.proxy.ProxyServer;
  /** The plugin instance, for Velocity calls that take one. */
  getPlugin(): unknown;
  /** `plugins/minekube-network` on the proxy. */
  getDataDirectory(): java.nio.file.Path;
  /** The event waits for `handler` without holding Velocity's thread, so the handler can change its result. */
  listen(eventClass: string, order: PostOrder, handler: (event: unknown) => void): Subscription;
  /** Registers a command whose requirements, execution and suggestions run on the runtime's thread. */
  register(meta: com.velocitypowered.api.command.CommandMeta, command: com.velocitypowered.api.command.Command): Subscription;
  /** Registers a plugin message channel; `PluginMessageEvent` delivers its messages. */
  channel(channel: com.velocitypowered.api.proxy.messages.ChannelIdentifier): Subscription;
  /** Calls `callback` on the runtime's thread when `future` completes, unless the bundle stopped first. */
  await(future: java.util.concurrent.CompletableFuture<any>, callback: (value: unknown, failure: unknown) => void): Subscription;
}
