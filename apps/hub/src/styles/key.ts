import type * as Key from "../kit/Key.ts";
import type * as Minecraft from "../scene/Minecraft.ts";
import { colors } from "./brand.ts";

// The login key's look: a trial key turning to face the player, and over it what it does, clear of the hotbar.

/** The item that is the key. */
export const keyItem = "minecraft:trial_key";

/** Draws a `Key` as the login key: the key, its label above, and its hitbox around both. */
export const loginKey = <Msg, P extends Minecraft.Platform>(h: Minecraft.H<Msg, P>, parts: Key.Parts<Msg>) => [
  h.itemDisplay.at(parts.at.x, parts.at.y, parts.at.z).item(keyItem).scale(1.2).billboard("vertical"),
  h.textDisplay.at(parts.at.x, parts.at.y + 0.7, parts.at.z).scale(0.8).billboard("vertical").background(0x80141414)
    .children(h.span.color(colors.ink).children(" log in to "), h.span.color(colors.orange).bold().children("mk ")),
  parts.hitbox(h.interaction),
];
