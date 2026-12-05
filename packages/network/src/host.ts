/// <reference types="@minekube/velocity" />
import type { Host, Subscription } from "@minekube/runtime";

export type { Subscription };

/** When a listener runs among the others for the same event, as Velocity's `PostOrder` names it. */
export type PostOrder = "FIRST" | "EARLY" | "NORMAL" | "LATE" | "LAST";

/**
 * `com.minekube.network.runtime.NetworkHost`: what the Velocity runtime adds next to the proxy's own API.
 * Everything a bundle registers through it ends with the bundle's revision, and everything Velocity calls
 * back runs on the runtime's thread, the bundle's main thread: the host's handlers and every JS function
 * or object passed to Velocity.
 */
export interface NetworkHost extends Host {
  getProxy(): com.velocitypowered.api.proxy.ProxyServer;
  /** The plugin instance, for Velocity calls that take one. */
  getPlugin(): unknown;
  /** `plugins/minekube-network` on the proxy. */
  getDataDirectory(): java.nio.file.Path;
  /**
   * Calls `handler` with each event of `eventClass`, an instance of that class. The event waits for `handler`
   * without holding Velocity's thread, so the handler can change its result.
   */
  listen<K extends keyof JavaEvents>(eventClass: K, order: PostOrder, handler: (event: JavaEvents[K]) => void): Subscription;
  /** Registers a command for this plugin; a command written in JS runs on the runtime's thread. */
  register(meta: com.velocitypowered.api.command.CommandMeta, command: com.velocitypowered.api.command.Command): Subscription;
  /** Registers a plugin message channel; `PluginMessageEvent` delivers its messages. */
  channel(channel: com.velocitypowered.api.proxy.messages.ChannelIdentifier): Subscription;
}
