/// <reference types="@minekube/paper" />

export type EventPriority = "LOWEST" | "LOW" | "NORMAL" | "HIGH" | "HIGHEST" | "MONITOR";

/** A registration the runtime releases when its owner closes it or the game stops. */
export interface Subscription {
  close(): void;
}

/**
 * `com.minekube.games.runtime.GameHost`: what the Paper runtime adds next to the server's own API.
 * GraalJS exposes Kotlin properties as Java getters, so they are methods here too.
 */
export interface GameHost {
  getId(): string;
  getRevision(): string;
  getPreviousState(): string | null;
  getPlugin(): org.bukkit.plugin.Plugin;
  getServer(): org.bukkit.Server;
  listen(eventClass: string, priority: EventPriority, ignoreCancelled: boolean, handler: (event: unknown) => void): Subscription;
  schedule(delayTicks: number, periodTicks: number, task: () => void): Subscription;
  log(message: string): void;
  report(message: string): void;
}

declare global {
  var __minekubeHost: GameHost;
}

export const currentHost = (): GameHost => {
  const host = globalThis.__minekubeHost;
  if (host === undefined) throw new Error("No Minekube runtime: run this bundle on a server with the Minekube Games runtime.");
  return host;
};
