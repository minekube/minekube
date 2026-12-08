/// <reference types="@minekube/minecraft-types" />
import { Context } from "effect";
import type { ClientHost } from "./host.ts";

/** The Minecraft client a bundle runs in, with its full API typed from the client jar. */
export class MinecraftClient extends Context.Service<MinecraftClient, {
  readonly minecraft: net.minecraft.client.Minecraft;
  readonly host: ClientHost;
}>()("@minekube/client/MinecraftClient") {}
