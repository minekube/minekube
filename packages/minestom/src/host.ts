/// <reference types="@minekube/minestom-types" />
import type { Host, Subscription } from "@minekube/runtime";

export type { Subscription };

/**
 * `com.minekube.minestom.MinestomHost`: what the Minestom runtime adds next to Minestom's own API. Everything a game
 * registers through it ends with the game's revision, and everything Minestom calls back runs on the runtime's
 * thread, the game's main thread: the host's handlers and every JS function or object passed to Minestom.
 */
export interface MinestomHost extends Host {
  /** The server: Minestom's managers for instances, events, commands, connections and the scheduler. */
  getProcess(): net.minestom.server.ServerProcess;
  /** `minekube` in the server's directory: bundles, recordings, a game's own files. */
  getDataDirectory(): java.nio.file.Path;
  /**
   * Calls `handler` with each event of `eventClass`, an instance of that class. The event waits for `handler` on the
   * runtime's thread, so the handler can cancel it or set its results.
   */
  listen<K extends keyof JavaEvents>(eventClass: K, handler: (event: JavaEvents[K]) => void): Subscription;
  /** Registers a command with Minestom's command manager and sends players their new command list. */
  register(command: net.minestom.server.command.builder.Command): Subscription;
}
