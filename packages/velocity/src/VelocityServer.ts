/// <reference types="@minekube/velocity-types" />
import { Context } from "effect";
import type { VelocityHost } from "./host.ts";

/** The proxy a proxy bundle runs on, with the full Velocity API typed from its jars. */
export class VelocityServer extends Context.Service<VelocityServer, {
  readonly proxy: com.velocitypowered.api.proxy.ProxyServer;
  /** The plugin instance, for Velocity calls that take one (`CommandMeta.Builder.plugin`, …). */
  readonly plugin: unknown;
  readonly host: VelocityHost;
}>()("@minekube/velocity/VelocityServer") {}
