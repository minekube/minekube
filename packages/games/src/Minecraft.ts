import { Component, type View } from "effect/ui";
import type { Paper } from "./Paper.ts";

/**
 * The Minecraft vocabulary: what a game adds to its host-free logic on a server. Its host marker is
 * `Paper`, so mounting one needs the server. Tags for menus, sidebars and boss bars come here.
 */
export interface Elements extends View.Elements {
  readonly Tags: {};
  readonly Host: Paper;
}

export const vocabulary: View.Vocabulary<Elements> = { name: "Minecraft", tags: {} };

/** `Html.component` for Minecraft: finish a `Component.define(...).logic(...)` with server subscriptions. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- its signature is effect/ui's `Component.Define`, not ours to give a data-last form
export const component: Component.Define<Elements> = Component.withElements(vocabulary);
