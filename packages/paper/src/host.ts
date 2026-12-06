/// <reference types="@minekube/paper-types" />
import type { Host, Subscription } from "@minekube/runtime";

export type { Subscription };

export type EventPriority = "LOWEST" | "LOW" | "NORMAL" | "HIGH" | "HIGHEST" | "MONITOR";

/** `com.minekube.paper.PaperHost`: what the Paper runtime adds next to the server's own API. */
export interface PaperHost extends Host {
  getPlugin(): org.bukkit.plugin.Plugin;
  getServer(): org.bukkit.Server;
  /** Calls `handler` with each event of `eventClass`, an instance of that class. */
  listen<K extends keyof JavaEvents>(eventClass: K, priority: EventPriority, ignoreCancelled: boolean, handler: (event: JavaEvents[K]) => void): Subscription;
  /**
   * Makes `/name` a server command, `/<game id>:name` too, and sends players their new command list. Running it
   * calls `execute`, typing it `suggest`, both on the server thread.
   */
  command(
    name: string,
    description: string,
    usage: string,
    aliases: ReadonlyArray<string>,
    execute: (sender: org.bukkit.command.CommandSender, args: JavaArray<string>) => void,
    suggest: (sender: org.bukkit.command.CommandSender, args: JavaArray<string>) => ReadonlyArray<string>,
  ): Subscription;
}
