/// <reference types="@minekube/paper-types" />
import { Context } from "effect";
import type { PaperHost } from "./host.ts";

/** The server a game runs on, with the full Paper API typed from the installed jars. */
export class PaperServer extends Context.Service<PaperServer, {
  readonly server: org.bukkit.Server;
  readonly plugin: org.bukkit.plugin.Plugin;
  readonly host: PaperHost;
}>()("@minekube/paper/PaperServer") {}
