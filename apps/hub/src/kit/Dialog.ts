import type { View } from "effect/ui";
import type * as Minecraft from "../scene/Minecraft.ts";

/**
 * A dialog a player opens and closes: Minecraft's native form, over the game.
 *
 * `Dialog` is headless. The consumer owns whether it is open and how often it was opened (`opened`, counting from
 * 1), and stores what `onClose` reports. It draws the dialog with `parts.root(h.dialog)` and the button that closes
 * it with `parts.close(h.button)`, in the consumer's look. A player who closes the dialog with Escape tells the
 * server nothing, so the consumer still has it open: opening it again counts up `opened`, and the dialog shows anew.
 */

/** What a `Dialog` gives its `view`. */
export interface Parts<Msg> {
  /** The consumer's `h.dialog`, shown for this opening. */
  readonly root: (element: Minecraft.Dialog<Msg>) => Minecraft.Dialog<Msg>;
  /** The consumer's `h.button` that closes the dialog: below the others, as Escape does, and reported to `onClose`. */
  readonly close: (element: Minecraft.Button<Msg>) => Minecraft.Button<Msg>;
}

/**
 * A dialog: while `open`, calls `view` with its parts and returns what it returns; nothing while closed. Put it inside
 * the player's `viewer`.
 */
export const Dialog = <Msg, A>(_h: View.Helper<Msg, unknown>, options: {
  readonly open: boolean;
  /** How often the dialog was opened: a new count shows it again. */
  readonly opened: number;
  /** The message a click on the close button sends. */
  readonly onClose: () => Msg;
  readonly view: (parts: Parts<Msg>) => A;
}): A | undefined =>
  options.open
    ? options.view({
      root: (element) => element.key(`opening-${options.opened}`),
      close: (element) => element.exit().on("click", () => options.onClose()),
    })
    : undefined;
