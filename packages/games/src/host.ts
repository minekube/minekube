/// <reference types="@minekube/paper" />
import type { Host, Subscription } from "@minekube/runtime";

export type { Subscription };

export type EventPriority = "LOWEST" | "LOW" | "NORMAL" | "HIGH" | "HIGHEST" | "MONITOR";

/** `com.minekube.games.runtime.GameHost`: what the Paper runtime adds next to the server's own API. */
export interface GameHost extends Host {
  getPlugin(): org.bukkit.plugin.Plugin;
  getServer(): org.bukkit.Server;
  listen(eventClass: string, priority: EventPriority, ignoreCancelled: boolean, handler: (event: unknown) => void): Subscription;
}
