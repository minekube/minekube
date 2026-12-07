import { Array, Record } from "effect";
import type { Renderer, View } from "effect/ui";

// One Effect UI host made of several, one per vocabulary, so one view can hold elements of each: the world's blocks
// and the scene's displays in one tree. The composite keeps the tree as the renderer built it; each part sees only its
// own elements, every one under the nearest ancestor of its own vocabulary, else under the part's container, in
// document order, as if the elements of the other vocabularies were not there. Text goes to the part of the element
// that holds it. At the end of each flush the composite brings each part's tree in line with its own, then commits the
// parts in order. Events reach handlers within one part: a world click bubbles through world elements, a display's
// through scene elements.

/** An element of one part, as that part's host knows it; the part keeps its nodes' type to itself. */
interface Inner {
  readonly part: Part;
  readonly setText: (text: string) => void;
  readonly setAttr: (name: string, value: string | undefined, previous: string | undefined) => void;
  readonly setProp: (name: string, value: unknown) => void;
  readonly setEvents: (handlers: Readonly<Record<string, View.Handler<unknown, any>>>, dispatch: Renderer.Dispatch, options: Readonly<Record<string, View.EventOptions>>) => void;
}

/** A host of one vocabulary, its container, and the operations the composite needs, typed for its nodes. */
export interface Part {
  readonly vocabulary: View.Vocabulary<any>;
  readonly elements: ReadonlyArray<string>;
  /** Makes an element or text of this part. */
  readonly element: (tag: string, props: Readonly<Record<string, unknown>>) => Inner;
  readonly text: (text: string) => Inner;
  /** Puts `inners`, all of this part, as the children of `parent` (its container when undefined), in this order. */
  readonly arrange: (parent: Inner | undefined, inners: ReadonlyArray<Inner>) => void;
  /** Takes `inner` out of its parent, if it has one. */
  readonly detach: (inner: Inner) => void;
  readonly commit: () => void;
}

/** A part from a host of `vocabulary` and the container its view renders in. */
export const part = <N>(vocabulary: View.Vocabulary<any>, host: Renderer.Host<N>, container: N): Part => {
  const nodes = new Map<Inner, N>();
  const inner = (node: N): Inner => {
    const made: Inner = {
      part: self,
      setText: (text) => host.setText(node, text),
      setAttr: (name, value, previous) => host.setAttr(node, name, value, previous),
      setProp: (name, value) => host.setProp(node, name, value),
      setEvents: (handlers, dispatch, options) => host.setEvents(node, handlers, dispatch, options),
    };
    nodes.set(made, node);
    return made;
  };
  const nodeOf = (at: Inner | undefined): N | undefined => (at === undefined ? container : nodes.get(at));
  /** What the composite last placed under each node. */
  const placed = new Map<N, ReadonlyArray<N>>();
  const self: Part = {
    vocabulary,
    elements: host.elements === "any" ? [vocabulary.name] : host.elements,
    element: (tag, props) => inner(host.createElement(tag, props)),
    text: (text) => inner(host.createText(text)),
    arrange: (parent, inners) => {
      const into = nodeOf(parent);
      if (into === undefined) return;
      const wanted: Array<N> = [];
      for (const at of inners) {
        const node = nodes.get(at);
        if (node !== undefined) wanted.push(node);
      }
      const kept = new Set(wanted);
      // What is there and should not be goes first; then each wanted node, from the last, goes before the one after it
      // unless it is there already.
      const present: Array<N> = [];
      // A container's first child is not known to the host: the composite only ever arranges what it put there, so the
      // nodes under `into` are found from the wanted ones and the ones it placed before (`placed`).
      for (const node of placed.get(into) ?? []) if (host.parentOf(node) === into) present.push(node);
      for (const node of present) if (!kept.has(node)) host.remove(node);
      for (let at = wanted.length - 1; at >= 0; at--) {
        const node = wanted[at];
        const next = wanted[at + 1];
        if (host.parentOf(node) === into && host.nextOf(node) === next) continue;
        host.insertBefore(into, node, next);
      }
      placed.set(into, wanted);
    },
    detach: (at) => {
      const node = nodes.get(at);
      if (node !== undefined && host.parentOf(node) !== undefined) host.remove(node);
    },
    commit: () => host.commit?.(),
  };
  return self;
};

/** A node of the composite's tree. */
export interface Node {
  readonly id: number;
  /** The tag of an element; undefined for text. */
  readonly tag: string | undefined;
  /** The part an element belongs to; for text, the part it was made in, that of the element it was put under. */
  owner: Part | undefined;
  inner: Inner | undefined;
  /** For text: what was set on it, so it can be made again in another part. */
  text: string;
  parent: Node | undefined;
  readonly children: Array<Node>;
}

export interface Composite {
  readonly host: Renderer.Host<Node>;
  readonly container: Node;
}

/** One host made of `parts`, in this order: the first part takes text at the root, and commits first. */
export const make = (parts: ReadonlyArray<Part>, name: string): Composite => {
  let next = 1;
  const byTag = new Map<string, Part>();
  for (const at of parts) for (const tag of Record.keys(at.vocabulary.tags)) if (!byTag.has(tag)) byTag.set(tag, at);
  const container: Node = { id: 0, tag: undefined, owner: undefined, inner: undefined, text: "", parent: undefined, children: [] };
  /** Per part, the composite nodes whose children in that part may have changed: `container` stands for its root. */
  const dirty = new Map<Part, Set<Node>>();

  /** The node whose inner is `part`'s parent for children of `at`: `at` itself or the nearest above it of that part. */
  const anchor = (at: Node, of: Part): Node | undefined => {
    for (let up: Node | undefined = at; up !== undefined; up = up.parent) {
      if (up === container) return container;
      if (up.tag !== undefined && up.owner === of) return up;
    }
    // Under an element that is not placed yet: arranged once it is.
    return undefined;
  };
  const touch = (at: Node) => {
    for (const of of parts) {
      const found = anchor(at, of);
      if (found === undefined) continue;
      let set = dirty.get(of);
      if (set === undefined) dirty.set(of, (set = new Set()));
      set.add(found);
    }
  };
  /** The nodes of `of` that are `at`'s children there: its own children of that part, and theirs through others. */
  const childrenIn = (at: Node, of: Part): Array<Inner> => {
    const out: Array<Inner> = [];
    for (const child of at.children) {
      if (child.tag === undefined) {
        // Text belongs to the part of the element that holds it: the first part at the root.
        const holder = at === container ? parts[0] : at.owner;
        if (holder !== of) continue;
        if (child.inner === undefined || child.inner.part !== of) {
          if (child.inner !== undefined) child.inner.part.detach(child.inner);
          child.inner = of.text(child.text);
          child.owner = of;
        }
        out.push(child.inner);
      } else if (child.owner === of && child.inner !== undefined) out.push(child.inner);
      else out.push(...childrenIn(child, of));
    }
    return out;
  };
  /**
   * Takes a removed subtree out of each part's tree: its own node, and for every other part the nodes of it whose part
   * parent is outside the subtree. What hangs under those stays with them, so the subtree can be placed again whole.
   */
  const detach = (at: Node) => {
    if (at.inner !== undefined) at.inner.part.detach(at.inner);
    const tops = (from: Node, of: Part) => {
      for (const child of from.children) {
        if (child.tag !== undefined && child.owner === of) {
          if (child.inner !== undefined) of.detach(child.inner);
        } else if (child.tag !== undefined) tops(child, of);
      }
    };
    for (const of of parts) if (of !== at.owner) tops(at, of);
  };

  const host: Renderer.Host<Node> = {
    createElement: (tag, props) => {
      const owner = byTag.get(tag);
      if (owner === undefined) throw new Error(`<${tag}> is in none of ${Array.join(Array.map(parts, (at) => at.vocabulary.name), ", ")}`);
      return { id: next++, tag, owner, inner: owner.element(tag, props), text: "", parent: undefined, children: [] };
    },
    createText: (text) => ({ id: next++, tag: undefined, owner: undefined, inner: undefined, text, parent: undefined, children: [] }),
    setText: (at, text) => {
      at.text = text;
      at.inner?.setText(text);
    },
    setAttr: (at, name, value, previous) => at.inner?.setAttr(name, value, previous),
    setProp: (at, name, value) => at.inner?.setProp(name, value),
    insertBefore: (parent, at, ref) => {
      if (at.parent !== undefined) host.remove(at);
      at.parent = parent;
      const position = ref === undefined ? -1 : parent.children.indexOf(ref);
      if (position < 0) parent.children.push(at);
      else parent.children.splice(position, 0, at);
      touch(parent);
    },
    remove: (at) => {
      const parent = at.parent;
      if (parent === undefined) return;
      touch(parent);
      parent.children.splice(parent.children.indexOf(at), 1);
      at.parent = undefined;
      detach(at);
    },
    parentOf: (at) => at.parent,
    nextOf: (at) => at.parent?.children[at.parent.children.indexOf(at) + 1],
    setEvents: (at, handlers, dispatch, options) => at.inner?.setEvents(handlers, dispatch, options),
    elements: [name, ...Array.flatMap(parts, (at) => at.elements)],
    controlled: new Set(),
    runsMounts: false,
    commit: () => {
      for (const [of, anchors] of dirty) {
        for (const at of anchors) {
          if (at !== container && at.inner === undefined) continue;
          of.arrange(at === container ? undefined : at.inner, childrenIn(at, of));
        }
      }
      dirty.clear();
      for (const at of parts) at.commit();
    },
  };
  return { host, container };
};
