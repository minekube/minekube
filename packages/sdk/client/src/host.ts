/// <reference types="@minekube/minecraft-types" />
import type { Host, Subscription } from "@minekube/runtime";

/** `com.minekube.client.runtime.ClientHost`: what the client runtime adds next to the client's own API. */
export interface ClientHost extends Host {
  getClient(): net.minecraft.client.Minecraft;
  /**
   * Calls `listener` at the end of every client tick with the sections the client marked to be
   * drawn again since the last one (block, light and chunk changes), as `x, y, z` triples, when
   * there were any. The world already reflects the changes.
   */
  onSectionsChanged(listener: (sections: JavaArray<number>) => void): Subscription;
}
