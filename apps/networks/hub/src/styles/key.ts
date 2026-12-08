import type * as Key from "../kit/Key.ts";
import type * as Minecraft from "../scene/Minecraft.ts";
import { colors } from "./brand.ts";

// The login key's look: a trial key turning to face the player, and over it what it does, clear of the hotbar.

/** The item that is the key. */
export const keyItem = "minecraft:trial_key";

/** How large the key is drawn, in blocks: its item's 16 pixels span this. */
const scale = 1.2;

/** Where the label floats, above the key's middle. */
const labelAbove = 0.7;

/**
 * The box that takes the clicks, as the key is drawn: the trial key's pixels fill the middle half of its sprite
 * across and all but its lowest pixels down, and the label sits on top. Axis-aligned, so as wide as the key looks
 * from any side, and no wider: a click right of the key does not count.
 */
const hitbox = { width: scale * 0.5, bottom: -scale * 0.42, top: labelAbove + 0.3 } as const;

/** Draws a `Key` as the login key: the key, its label above, and the box that takes clicks on both. */
export const loginKey = <Msg, P extends Minecraft.Platform>(h: Minecraft.H<Msg, P>, parts: Key.Parts<Msg>) => [
  h.itemDisplay.at(parts.at.x, parts.at.y, parts.at.z).item(keyItem).scale(scale).billboard("vertical"),
  h.textDisplay.at(parts.at.x, parts.at.y + labelAbove, parts.at.z).scale(0.8).billboard("vertical").background(0x80141414)
    .children(h.span.color(colors.ink).children(" log in to "), h.span.color(colors.orange).bold().children("mk ")),
  parts.hitbox(h.interaction.at(parts.at.x, parts.at.y + hitbox.bottom, parts.at.z).size(hitbox.width, hitbox.top - hitbox.bottom)),
];
