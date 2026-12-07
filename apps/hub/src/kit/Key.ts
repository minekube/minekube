import type { View } from "effect/ui";
import type * as Minecraft from "../scene/Minecraft.ts";

/**
 * Something in the world a player uses by clicking it, such as the hub's login key.
 *
 * `Key` is headless. It owns what a click reports (`onUse`); the consumer draws the thing around `at`, with displays
 * of its own, and places and sizes the box that takes the clicks, `parts.hitbox(h.interaction)`, to cover what it
 * drew: only the look knows where its pixels are.
 */

/** A point in the world. */
export interface At {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

/** What a `Key` gives its `view`. */
export interface Parts<Msg> {
  /** Where the thing floats: its middle. */
  readonly at: At;
  /** The consumer's `h.interaction`, placed and sized by the consumer, made to take the clicks. */
  readonly hitbox: (element: Minecraft.Interaction<Msg>) => Minecraft.Interaction<Msg>;
}

/** A key at `at`: calls `view` with its parts and returns what it returns. */
export const Key = <Msg, PlayerId, A>(_h: View.Helper<Msg, unknown>, options: {
  readonly at: At;
  /** The message a click by `player` sends. */
  readonly onUse: (player: PlayerId) => Msg;
  readonly view: (parts: Parts<Msg>) => A;
  /** The player of a click, as the consumer names players. */
  readonly player: (id: Minecraft.PlayerId) => PlayerId;
}): A =>
  options.view({
    at: options.at,
    hitbox: (element) => element.on("click", (click) => options.onUse(options.player(click.player))),
  });
