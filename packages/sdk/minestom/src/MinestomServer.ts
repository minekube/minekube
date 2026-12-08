/// <reference types="@minekube/minestom-types" />
import { Context } from "effect";
import type { MinestomHost } from "./host.ts";

/** The Minestom server a game runs on, with Minestom's whole API typed from its jars. */
export class MinestomServer extends Context.Service<MinestomServer, {
  /** Minestom's managers: `instance()`, `eventHandler()`, `command()`, `connection()`, `scheduler()`, … */
  readonly process: net.minestom.server.ServerProcess;
  readonly host: MinestomHost;
}>()("@minekube/minestom/MinestomServer") {}
