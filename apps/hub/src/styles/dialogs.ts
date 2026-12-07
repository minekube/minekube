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
        h.span.color(colors.muted).children(", for a one-time code. Then "),
        h.span.color(colors.orange).children("/networks"),
        h.span.color(colors.muted).children(" takes you to yours."),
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

/** What the networks dialog shows: a player's networks, or why it can't, as the Hub knows them (`Hub.Places`). */
export type Networks =
  | { readonly _tag: "Looking" }
  | { readonly _tag: "Unknown"; readonly reason: string }
  | { readonly _tag: "Unlinked" }
  | {
    readonly _tag: "Linked";
    readonly networks: ReadonlyArray<{ readonly name: string; readonly deployed: boolean; readonly address: string | undefined }>;
    /** The player owns more networks than these. */
    readonly more: boolean;
  };

/** The command that makes a game and plays it here first, for a player with no network yet. */
export const createCommand = "mk dev --init my-game";

/**
 * Draws a player's networks dialog of a `Dialog`: one button per network, which joins it (`onJoin`) where something
 * is deployed, and copies `mk deploy` where nothing is yet; how to make one when there are none; `onLogin` where the
 * player has not logged in to mk.
 */
export const networksDialog = <Msg, P extends Minecraft.Platform>(
  h: Minecraft.H<Msg, P>,
  parts: Dialog.Parts<Msg>,
  options: { readonly networks: Networks; readonly onJoin: (network: string) => Msg; readonly onLogin: () => Msg },
): Minecraft.Dialog<Msg> => {
  const { networks } = options;
  const root = parts.root(h.dialog.heading("Your networks").width(300).columns(1));
  const done = parts.close(h.button).children("Done");
  switch (networks._tag) {
    case "Looking":
      return root.children(h.span.color(colors.muted).children("Looking up your networks..."), done);
    case "Unknown":
      return root.children(h.span.color(colors.muted).children(`Your networks can't be shown right now: ${networks.reason}.`), done);
    case "Unlinked":
      return root.children(
        h.span.color(colors.muted).children("Log in to "),
        h.span.color(colors.orange).children("mk"),
        h.span.color(colors.muted).children(" with your Minecraft account, and your networks show here."),
        h.button.on("click", () => options.onLogin()).tooltip("A one-time code for mk login").children("Log in to mk"),
        done,
      );
    case "Linked": {
      if (networks.networks.length === 0) {
        return root.children(
          h.span.color(colors.ink).children("You have no network yet."),
          "\n\n",
          h.span.color(colors.muted).children("Make a game with "),
          h.span.color(colors.orange).children("mk init"),
          h.span.color(colors.muted).children(", or "),
          h.span.color(colors.orange).children(createCommand),
          h.span.color(colors.muted).children(" to play it here first, then "),
          h.span.color(colors.orange).children("mk deploy"),
          h.span.color(colors.muted).children(" puts it online."),
          h.button.copy(createCommand).tooltip(createCommand).children("Copy command"),
          h.button.link(page(docs.start.path)).tooltip(page(docs.start.path)).children(docs.start.label),
          done,
        );
      }
      const waiting = Array.filter(networks.networks, (network) => !network.deployed);
      const joinable = waiting.length < networks.networks.length;
      return root.children(
        ...(joinable ? [h.span.color(colors.muted).children("Join one of your networks.")] : []),
        ...(waiting.length === 0
          ? []
          : [
            ...(joinable ? ["\n\n"] : []),
            h.span.color(colors.muted).children(waiting.length === 1 ? "Nothing is deployed to " : "Nothing is deployed yet to "),
            h.span.color(colors.ink).children(Array.join(Array.map(waiting, (network) => network.name), ", ")),
            h.span.color(colors.muted).children(waiting.length === 1 ? " yet: run " : ": run "),
            h.span.color(colors.orange).children("mk deploy"),
            h.span.color(colors.muted).children(" in its project."),
          ]),
        ...(networks.more
          ? [
            "\n\n",
            h.span.color(colors.muted).children("You have more networks than fit here: "),
            h.span.color(colors.orange).children("mk network list"),
            h.span.color(colors.muted).children(" lists them all."),
          ]
          : []),
        ...Array.map(networks.networks, (network) =>
          network.deployed
            ? h.button.on("click", () => options.onJoin(network.name)).tooltip(network.address ?? network.name).children(`Join ${network.name}`)
            : h.button.copy("mk deploy").tooltip("Nothing deployed yet: copy mk deploy, and run it in its project").children(`${network.name}: deploy first`)),
        done,
      );
    }
  }
};
