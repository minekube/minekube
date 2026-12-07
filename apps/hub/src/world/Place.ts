import type { Renderer, View } from "effect/ui";
import * as Minecraft from "../scene/Minecraft.ts";
import * as Composite from "./Composite.ts";
import * as World from "./World.ts";

// A place: the world vocabulary's blocks and the Minecraft vocabulary's displays, bars and dialogs in one view, which a
// composite host (`Composite.ts`) shows on both hosts. Blocks for what stands, displays for what moves or reads: a
// hall's walls, and its departure board's text and its clock's hands. The two vocabularies share no tag.

/** The vocabulary's name, which a host lists to show it. */
export const name = "place";

/** The type-level vocabulary for platform `P`, mounted on a host that `Host` marks. */
export interface Elements<P extends Minecraft.Platform = Minecraft.Platform, Host = never> extends View.Elements {
  readonly Tags: World.Tags<this["Msg"]> & Minecraft.Tags<this["Msg"], P>;
  readonly Host: Host;
}

/** The vocabulary for platform `P`, as `Component.withElements` takes it. */
export const vocabulary = <P extends Minecraft.Platform>(): View.Vocabulary<Elements<P>> => ({
  name,
  tags: { ...World.tags, ...Minecraft.tags },
  textParents: [...World.textParents, ...Minecraft.textParents],
});

/** The view helper of the vocabulary, for view functions shared between components. */
export type H<Msg, P extends Minecraft.Platform = Minecraft.Platform> = View.WithTags<Msg, unknown, Elements<P>>;

/** A host and the container a view renders in, as a surface gives them. */
export interface Surface<N> {
  readonly renderer: Renderer.Host<N>;
  readonly container: N;
}

/**
 * One host for a place: the world's blocks on `blocks`, the displays on `scene`, in `world` (the platform's world the
 * blocks are in), so a display needs no `h.world` around it. A display in another world still names it.
 */
export const host = <W, S>(blocks: Surface<W>, scene: Surface<S>, world: unknown): Composite.Composite => {
  const root = scene.renderer.createElement("world", {});
  scene.renderer.setProp(root, "world", world);
  scene.renderer.insertBefore(scene.container, root, undefined);
  return Composite.make([Composite.part(World.vocabulary, blocks.renderer, blocks.container), Composite.part(Minecraft.vocabulary(), scene.renderer, root)], name);
};
