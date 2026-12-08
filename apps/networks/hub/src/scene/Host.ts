import { Array, Predicate, Record } from "effect";
import { dual } from "effect/Function";
import type { Renderer, View } from "effect/ui";
import type { ButtonAction, DialogButton, PlayerId, Run, Text, TextStyle } from "./Minecraft.ts";
import { name as vocabulary } from "./Minecraft.ts";

// The Effect UI host for the Minecraft vocabulary. It keeps the rendered tree, nodes shaped as @minekube/runtime's
// Tree (tag, text, attrs, props, children, parent), and at the end of each flush hands the platform the few changes
// that flush made: a thing to spawn, the props of one that changed (only those), a thing to remove. What is a thing:
// each display, picture, interaction, bar, title, dialog, tab list and list entry, and each `viewer` (a player's
// size). Text, spans, buttons and a tab list's header and footer fold into the thing that holds them. The platform's
// adapter applies the changes and reports clicks back through `fire`.

/** A node of the rendered tree, as @minekube/runtime's `Tree.Node`, with the id the platform knows it by. */
export interface Node {
  readonly id: number;
  readonly tag?: string;
  text?: string;
  readonly attrs: Record<string, string>;
  readonly props: Record<string, unknown>;
  readonly children: Node[];
  parent?: Node | undefined;
  events?: { readonly handlers: Readonly<Record<string, View.Handler<unknown, any>>>; readonly dispatch: Renderer.Dispatch } | undefined;
}

/** Where a thing exists: in which of the platform's worlds, and for one player or everyone there. */
export interface Scope {
  readonly world: unknown;
  readonly viewer: PlayerId | undefined;
}

/** A change for the platform to apply. */
export type Op =
  | { readonly _tag: "Spawn"; readonly id: number; readonly tag: Thing; readonly scope: Scope; readonly props: Readonly<Record<string, unknown>> }
  /** `props` holds only what changed; a prop that is gone is `undefined`. */
  | { readonly _tag: "Update"; readonly id: number; readonly tag: Thing; readonly props: Readonly<Record<string, unknown>> }
  | { readonly _tag: "Despawn"; readonly id: number; readonly tag: Thing };

/** The tags the platform spawns. */
export const things = ["textDisplay", "blockDisplay", "itemDisplay", "interaction", "picture", "bossBar", "actionBar", "title", "dialog", "tabList", "listEntry", "viewer"] as const;
export type Thing = (typeof things)[number];

const thingTags: ReadonlySet<string | undefined> = new Set(things);
const isThing = (tag: string | undefined): tag is Thing => thingTags.has(tag);

/** Things that need a world around them; bars, titles and dialogs without one are for every player. */
const placed: ReadonlyArray<Thing> = ["textDisplay", "blockDisplay", "itemDisplay", "interaction", "picture"];

/** Things whose children are their text. */
const texts: ReadonlyArray<Thing> = ["textDisplay", "bossBar", "actionBar", "title", "dialog", "listEntry"];

export interface Scene {
  readonly host: Renderer.Host<Node>;
  /** What to mount the view in. */
  readonly container: Node;
  /**
   * Sends `event` with `payload` to the handler on the thing (or dialog button) `id`, or the nearest one above it.
   * False when nothing handles it or the handler sends no message.
   */
  readonly fire: (id: number, event: string, payload: unknown) => boolean;
}

/** What the platform last applied for a thing. */
interface Applied {
  readonly tag: Thing;
  readonly scope: Scope;
  readonly props: Readonly<Record<string, unknown>>;
  /** A dialog's buttons, which `fire` finds by id. */
  readonly buttons: ReadonlyArray<Node>;
}

/** Makes a host that hands each flush's changes to `apply`, in one call per flush. */
export const make = (apply: (ops: ReadonlyArray<Op>) => void): Scene => {
  let next = 1;
  const node = (fields: Pick<Node, "tag" | "text" | "props">): Node => ({ id: next++, ...fields, attrs: {}, children: [] });
  const container = node({ tag: "root", props: {} });
  const applied = new Map<Node, Applied>();
  const byId = new Map<number, Node>();
  /** Things that may have changed since the last flush. */
  const touched = new Set<Node>();

  const owner = (at: Node | undefined): Node | undefined => {
    for (let up = at; up !== undefined; up = up.parent) if (isThing(up.tag)) return up;
    return undefined;
  };
  const touchTree = (at: Node) => {
    if (isThing(at.tag)) touched.add(at);
    for (const child of at.children) touchTree(child);
  };
  /** Marks what a change of `at` affects: the thing it belongs to, or, for a world or viewer, all inside it. */
  const touch = (at: Node) => {
    if (at.tag === "world" || at.tag === "viewer") touchTree(at);
    else {
      const thing = owner(at);
      if (thing !== undefined) touched.add(thing);
    }
  };

  const host: Renderer.Host<Node> = {
    createElement: (tag, props) => node({ tag, props: { ...props } }),
    createText: (text) => node({ text, props: {} }),
    setText: (at, text) => {
      at.text = text;
      touch(at);
    },
    setAttr: (at, name, value) => {
      if (value === undefined) delete at.attrs[name];
      else at.attrs[name] = value;
      touch(at);
    },
    setProp: (at, name, value) => {
      if (value === undefined) delete at.props[name];
      else at.props[name] = value;
      touch(at);
    },
    insertBefore: (parent, at, ref) => {
      if (at.parent !== undefined) host.remove(at);
      at.parent = parent;
      const index = ref === undefined ? -1 : parent.children.indexOf(ref);
      if (index < 0) parent.children.push(at);
      else parent.children.splice(index, 0, at);
      touchTree(at);
      touch(parent);
    },
    remove: (at) => {
      const parent = at.parent;
      if (parent === undefined) return;
      parent.children.splice(parent.children.indexOf(at), 1);
      at.parent = undefined;
      touchTree(at);
      touch(parent);
    },
    parentOf: (at) => at.parent,
    nextOf: (at) => at.parent?.children[at.parent.children.indexOf(at) + 1],
    setEvents: (at, handlers, dispatch) => {
      at.events = { handlers, dispatch };
    },
    elements: [vocabulary],
    controlled: new Set(),
    runsMounts: false,
    commit: () => {
      if (touched.size === 0) return;
      const despawns: Op[] = [];
      const changes: Op[] = [];
      for (const thing of touched) {
        const tag = thing.tag;
        if (!isThing(tag)) continue;
        const before = applied.get(thing);
        const now = connected(thing, container) ? resolve(thing, tag) : undefined;
        if (before !== undefined && (now === undefined || !sameScope(before.scope, now.scope))) {
          despawns.push({ _tag: "Despawn", id: thing.id, tag });
          forget(thing, before);
        }
        if (now === undefined) continue;
        for (const button of now.buttons) byId.set(button.id, button);
        if (before === undefined || !sameScope(before.scope, now.scope)) {
          changes.push({ _tag: "Spawn", id: thing.id, tag, scope: now.scope, props: now.props });
          byId.set(thing.id, thing);
        } else {
          for (const button of before.buttons) if (!now.buttons.includes(button)) byId.delete(button.id);
          const changed = diff(before.props, now.props);
          if (changed !== undefined) changes.push({ _tag: "Update", id: thing.id, tag, props: changed });
        }
        applied.set(thing, now);
      }
      touched.clear();
      if (despawns.length + changes.length > 0) apply([...despawns, ...changes]);
    },
  };

  const forget = (thing: Node, before: Applied) => {
    applied.delete(thing);
    byId.delete(thing.id);
    for (const button of before.buttons) byId.delete(button.id);
  };

  const fire = (id: number, event: string, payload: unknown): boolean => {
    for (let at = byId.get(id); at !== undefined; at = at.parent) {
      const handler = at.events?.handlers[event];
      if (at.events !== undefined && handler !== undefined) return at.events.dispatch(event, handler, payload);
    }
    return false;
  };

  return { host, container, fire };
};

const connected = (at: Node, container: Node): boolean => {
  let up = at;
  while (up.parent !== undefined) up = up.parent;
  return up === container;
};

/** The scope, props and buttons of a thing as the tree holds it now. */
const resolve = (thing: Node, tag: Thing): Applied => {
  let world: unknown = undefined;
  let viewer: PlayerId | undefined = undefined;
  for (let up: Node | undefined = thing; up !== undefined; up = up.parent) {
    if (viewer === undefined && up.tag === "viewer") viewer = up.attrs["player"];
    if (world === undefined && up.tag === "world") world = up.props["world"];
  }
  if (world === undefined && Array.contains(placed, tag)) {
    throw new Error(`<${tag}> needs a world around it: h.world.instance(...)(...)`);
  }
  if (tag === "viewer" && viewer === undefined) throw new Error("<viewer> needs its player: h.viewer.player(id)");
  const props: Record<string, unknown> = { ...thing.props };
  const buttons = tag === "dialog" ? Array.filter(thing.children, (child) => child.tag === "button") : [];
  if (Array.contains(texts, tag)) props["text"] = textOf(Array.filter(thing.children, (child) => child.tag !== "button"));
  if (tag === "tabList") {
    const part = (name: "header" | "footer") =>
      textOf(Array.flatMap(Array.filter(thing.children, (child: Node) => child.tag === name), (child: Node) => child.children));
    props["header"] = part("header");
    props["footer"] = part("footer");
  }
  if (tag === "dialog") {
    props["buttons"] = Array.map(buttons, (button): DialogButton => {
      const action = button.props["action"];
      return {
        id: button.id,
        label: textOf(button.children),
        tooltip: Predicate.isString(button.props["tooltip"]) ? button.props["tooltip"] : undefined,
        width: Predicate.isNumber(button.props["width"]) ? button.props["width"] : 150,
        action: isAction(action) ? action : handles(button, "click") ? { _tag: "Event" } : { _tag: "Close" },
        exit: button.props["exit"] === true,
      };
    });
  }
  return { tag, scope: { world, viewer }, props, buttons };
};

const isAction = (value: unknown): value is ButtonAction => Predicate.isObject(value) && Predicate.hasProperty(value, "_tag");

const handles = (at: Node, event: string): boolean => at.events?.handlers[event] !== undefined;

/** The text of `children`: text nodes as they are, spans as styled runs; adjacent strings joined. */
const textOf = (children: ReadonlyArray<Node>): Text => {
  const out: (string | Run)[] = [];
  for (const child of children) {
    if (child.text !== undefined) {
      const last = out.at(-1);
      if (typeof last === "string") out[out.length - 1] = last + child.text;
      else out.push(child.text);
    } else if (child.tag === "span") out.push({ style: styleOf(child), children: textOf(child.children) });
  }
  return out;
};

const styleKeys = ["color", "bold", "italic", "underlined", "strikethrough", "obfuscated", "font", "click", "hover"] as const;

const styleOf = (span: Node): TextStyle => {
  const style: Record<string, unknown> = {};
  for (const key of styleKeys) if (span.props[key] !== undefined) style[key] = span.props[key];
  return style;
};

const sameScope = (a: Scope, b: Scope): boolean => a.world === b.world && a.viewer === b.viewer;

/** The props of `now` that differ from `before`, `undefined` for one that's gone; nothing if none do. */
const diff = (before: Readonly<Record<string, unknown>>, now: Readonly<Record<string, unknown>>): Record<string, unknown> | undefined => {
  let changed: Record<string, unknown> | undefined;
  for (const key of Record.keys(now)) if (!same(before[key], now[key])) (changed ??= {})[key] = now[key];
  for (const key of Record.keys(before)) if (!(key in now)) (changed ??= {})[key] = undefined;
  return changed;
};

/** Structural equality of plain data (what the vocabulary's Schemas describe); anything else by identity. */
export const same: {
  (b: unknown): (a: unknown) => boolean;
  (a: unknown, b: unknown): boolean;
} = dual(2, (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && Array.every(a, (item, index) => same(item, b[index]));
  if (!isPlain(a) || !isPlain(b)) return false;
  const keys = Record.keys(a);
  return keys.length === Record.keys(b).length && Array.every(keys, (key) => Record.has(b, key) && same(a[key], b[key]));
});

const isPlain = (value: unknown): value is Readonly<Record<string, unknown>> =>
  Predicate.isObject(value) && !Array.isArray(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
