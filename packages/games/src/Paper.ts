/// <reference types="@minekube/paper" />
import { Context } from "effect";
import type { GameHost } from "./host.ts";

/** The server a game runs on, with the full Paper API typed from the installed jars. */
export class Paper extends Context.Service<Paper, {
  readonly server: org.bukkit.Server;
  readonly plugin: org.bukkit.plugin.Plugin;
  readonly host: GameHost;
}>()("@minekube/games/Paper") {}
