import { Array } from "effect";
import type * as TabList from "../kit/TabList.ts";
import type * as Minecraft from "../scene/Minecraft.ts";
import type { Post } from "../Website.ts";
import { colors } from "./brand.ts";

// The tab list in Minekube's look: the name and what the hub is on top, the players in ink, and below them how many
// are here, the commands to know, and the newest post.

/** Draws a `TabList`: `posts` are the blog's newest, `time` the board's clock. */
export const hubTabList = <Msg, P extends Minecraft.Platform, Id extends string>(
  h: Minecraft.H<Msg, P>,
  parts: TabList.Parts<Msg, Id>,
  options: { readonly posts: ReadonlyArray<Post>; readonly time: string },
) => {
  const count = parts.entries.length;
  const latest = options.posts[0];
  return [
    parts.root(h.tabList).children(
      h.header(
        "\n",
        h.span.color(colors.orange).bold().children("Minekube"),
        "\n",
        h.span.color(colors.muted).children("the front door to every network"),
        "\n",
      ),
      h.footer(
        "\n",
        h.span.color(colors.ink).children(`${count}`),
        h.span.color(colors.muted).children(count === 1 ? " player here" : " players here"),
        ...(options.time === "" ? [] : [h.span.color(colors.muted).children(`  ·  ${options.time}`)]),
        "\n",
        h.span.color(colors.orange).children("/help"),
        h.span.color(colors.muted).children(" what's here  ·  "),
        h.span.color(colors.orange).children("/login"),
        h.span.color(colors.muted).children(" a code for mk"),
        ...(latest === undefined ? [] : ["\n", h.span.color(colors.muted).children("New: "), h.span.color(colors.ink).children(latest.title)]),
        "\n",
      ),
    ),
    ...Array.map(parts.entries, (entry) => entry.line(h.listEntry).children(h.span.color(colors.ink).children(entry.name))),
  ];
};
