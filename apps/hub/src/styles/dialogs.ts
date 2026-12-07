import { Array, Option } from "effect";
import type * as Dialog from "../kit/Dialog.ts";
import type * as Minecraft from "../scene/Minecraft.ts";
import { docs, page, type Post } from "../Website.ts";
import { colors } from "./brand.ts";

// The hub's dialogs in Minekube's look: what the hub is (`/help`), and a player's login code. Ink for what matters,
// muted for the rest, orange for what to type.

/** What the help dialog says and links to. */
export interface Help<Msg> {
  /** Whether the hub gives login codes here. */
  readonly login: boolean;
  /** The message its "Log in to mk" sends. */
  readonly onLogin: () => Msg;
  /** The blog's newest posts. */
  readonly posts: ReadonlyArray<Post>;
}

/** Draws the help dialog of a `Dialog`. */
export const helpDialog = <Msg, P extends Minecraft.Platform>(h: Minecraft.H<Msg, P>, parts: Dialog.Parts<Msg>, help: Help<Msg>): Minecraft.Dialog<Msg> => {
  const newest = Array.head(help.posts);
  return parts.root(h.dialog.heading("Minekube").width(320).columns(2)).children(
    h.span.color(colors.ink).children("This is the Minekube hub, the front door to every network on Minekube."),
    "\n\n",
    ...(help.login
      ? [
        h.span.color(colors.muted).children("To use "),
        h.span.color(colors.orange).children("mk"),
        h.span.color(colors.muted).children(", Minekube's CLI, log in with your Minecraft account: use the key, or type "),
        h.span.color(colors.orange).children("/login"),
        h.span.color(colors.muted).children(", for a one-time code."),
        "\n\n",
      ]
      : []),
    ...Option.match(newest, {
      onNone: () => [],
      onSome: (post) => [h.span.color(colors.muted).children("New on the blog: "), h.span.color(colors.ink).children(post.title), "\n\n"],
    }),
    h.span.color(colors.muted).children("The docs and the blog open in your browser."),
    // Four buttons, two by two: logging in where the hub gives codes, the docs, and the blog's newest post, or the
    // blog where the hub gives no codes.
    ...(help.login ? [h.button.on("click", () => help.onLogin()).tooltip("A one-time code for mk login").children("Log in to mk")] : []),
    h.button.link(page(docs.start.path)).tooltip(page(docs.start.path)).children(docs.start.label),
    h.button.link(page(docs.games.path)).tooltip(page(docs.games.path)).children(docs.games.label),
    Option.match(newest, {
      onNone: () => h.button.link(page(docs.blog.path)).tooltip(page(docs.blog.path)).children(docs.blog.label),
      onSome: (post) => h.button.link(post.url).tooltip(post.title).children("The new post"),
    }),
    ...(help.login || Option.isNone(newest) ? [] : [h.button.link(page(docs.blog.path)).tooltip(page(docs.blog.path)).children(docs.blog.label)]),
    parts.close(h.button).children("Done"),
  );
};

/** What the login dialog shows: the code, or that one is on its way, or that it ran out. */
export type Code =
  | { readonly _tag: "Held"; readonly code: string; readonly command: string; readonly until: string }
  | { readonly _tag: "Coming" }
  | { readonly _tag: "Expired" };

/** Draws a player's login dialog of a `Dialog`: `onNewCode` is what "New code" sends. */
export const loginDialog = <Msg, P extends Minecraft.Platform>(
  h: Minecraft.H<Msg, P>,
  parts: Dialog.Parts<Msg>,
  options: { readonly code: Code; readonly onNewCode: () => Msg },
): Minecraft.Dialog<Msg> => {
  const { code } = options;
  const newCode = h.button.on("click", () => options.onNewCode()).tooltip("For when this one was used, or you want another").children("New code");
  const howTo = h.button.link(page(docs.login.path)).tooltip("mk login in the CLI's docs").children("How it works");
  const root = parts.root(h.dialog.heading("Log in to mk").width(300).columns(2));
  switch (code._tag) {
    case "Held":
      return root.children(
        h.span.color(colors.muted).children("Your one-time code"),
        "\n\n",
        h.span.color(colors.ink).bold().children(code.code),
        "\n\n",
        h.span.color(colors.muted).children("Run "),
        h.span.color(colors.orange).children("mk login"),
        h.span.color(colors.muted).children(" and paste it, or copy the whole command for your agent. It works once, until "),
        h.span.color(colors.ink).children(code.until),
        h.span.color(colors.muted).children("."),
        h.button.copy(code.command).tooltip(code.command).children("Copy command"),
        h.button.copy(code.code).children("Copy code"),
        newCode,
        howTo,
        parts.close(h.button).children("Done"),
      );
    case "Coming":
      return root.children(h.span.color(colors.muted).children("Getting your code from the Minekube API..."), parts.close(h.button).children("Done"));
    case "Expired":
      return root.children(h.span.color(colors.muted).children("Your code ran out. Get a new one."), newCode, howTo, parts.close(h.button).children("Done"));
  }
};
