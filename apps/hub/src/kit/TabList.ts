import { Array } from "effect";
import type { View } from "effect/ui";
import type * as Minecraft from "../scene/Minecraft.ts";

/**
 * The tab list: what players see while they hold Tab, a header, the players, a footer.
 *
 * `TabList` is headless. The consumer owns who is listed, in the order it wants them, and draws the list with
 * `parts.root(h.tabList)` and each player's line with `entry.line(h.listEntry)`, in the consumer's look. The kit
 * puts the players in that order and names whose line each is.
 */

/** A player the list shows. */
export interface Player<Id extends string> {
  readonly player: Id;
  readonly name: string;
}

/** What a `TabList` gives its `view`. */
export interface Parts<Msg, Id extends string> {
  /** The consumer's `h.tabList`. */
  readonly root: (element: Minecraft.TabList<Msg>) => Minecraft.TabList<Msg>;
  /** The players, each with the part that makes the consumer's `h.listEntry` their line, in their place. */
  readonly entries: ReadonlyArray<Player<Id> & { readonly line: (element: Minecraft.ListEntry<Msg>) => Minecraft.ListEntry<Msg> }>;
}

/** A tab list of `players`, first first: calls `view` with its parts and returns what it returns. */
export const TabList = <Msg, Id extends string, A>(_h: View.Helper<Msg, unknown>, options: {
  readonly players: ReadonlyArray<Player<Id>>;
  readonly view: (parts: Parts<Msg, Id>) => A;
}): A =>
  options.view({
    root: (element) => element,
    entries: Array.map(options.players, (player, index) => ({
      ...player,
      line: (element) => element.key(player.player).player(player.player).order(options.players.length - index),
    })),
  });
