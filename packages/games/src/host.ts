/// <reference types="@minekube/paper" />
import type { Host, Subscription } from "@minekube/runtime";

export type { Subscription };

export type EventPriority = "LOWEST" | "LOW" | "NORMAL" | "HIGH" | "HIGHEST" | "MONITOR";

/** `com.minekube.games.runtime.GameHost`: what the Paper runtime adds next to the server's own API. */
export interface GameHost extends Host {
  getPlugin(): org.bukkit.plugin.Plugin;
  getServer(): org.bukkit.Server;
  /** Calls `handler` with each event of `eventClass`, an instance of that class. */
  listen<K extends keyof JavaEvents>(eventClass: K, priority: EventPriority, ignoreCancelled: boolean, handler: (event: JavaEvents[K]) => void): Subscription;
}
