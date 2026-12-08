import type { Renderer } from "effect/ui";

/**
 * A node of the tree a bundle's view renders into when its vocabulary shows nothing itself (`host`). The shape is the one `effect/ui/testing`
 * locators read (`tag`, `attrs`, `text`, `children`), so a test finds the same nodes the runtime holds.
 */
export interface Node {
  readonly tag?: string;
  text?: string;
  readonly attrs: Record<string, string>;
  readonly props: Record<string, unknown>;
  readonly children: Array<Node>;
  parent?: Node | undefined;
}

export const container = (): Node => ({ tag: "root", attrs: {}, props: {}, children: [] });

/**
 * The Effect UI host of a bundle whose vocabulary, named `elements`, shows nothing itself: it only keeps the tree.
 * A bundle that draws in the world mounts on a host of its own instead (`Mount`'s `view`).
 */
export const host = (elements: string): Renderer.Host<Node> => {
  const tree: Renderer.Host<Node> = {
    createElement: (tag) => ({ tag, attrs: {}, props: {}, children: [] }),
    createText: (text) => ({ text, attrs: {}, props: {}, children: [] }),
    setText: (node, text) => {
      node.text = text;
    },
    setAttr: (node, name, value) => {
      if (value === undefined) delete node.attrs[name];
      else node.attrs[name] = value;
    },
    setProp: (node, name, value) => {
      node.props[name] = value;
    },
    insertBefore: (parent, node, ref) => {
      if (node.parent !== undefined) tree.remove(node);
      node.parent = parent;
      const index = ref === undefined ? -1 : parent.children.indexOf(ref);
      if (index < 0) parent.children.push(node);
      else parent.children.splice(index, 0, node);
    },
    remove: (node) => {
      if (node.parent === undefined) return;
      node.parent.children.splice(node.parent.children.indexOf(node), 1);
      node.parent = undefined;
    },
    parentOf: (node) => node.parent,
    nextOf: (node) => node.parent?.children[node.parent.children.indexOf(node) + 1],
    setEvents: () => {},
    elements: [elements],
    controlled: new Set(),
    runsMounts: false,
  };
  return tree;
};
