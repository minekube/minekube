import type { Renderer } from "effect/ui";

/**
 * A node of the tree a game's view renders into. The shape is the one `effect/ui/testing`
 * locators read (`tag`, `attrs`, `text`, `children`), so a test finds the same nodes the server holds.
 */
export interface Node {
  readonly tag?: string;
  text?: string;
  readonly attrs: Record<string, string>;
  readonly props: Record<string, unknown>;
  readonly children: Array<Node>;
  parent?: Node | undefined;
}

export const container = (): Node => ({ tag: "server", attrs: {}, props: {}, children: [] });

/**
 * The Effect UI host a game mounts on. Game logic has no view yet, so this only keeps the tree;
 * Minecraft output (menus, sidebars, boss bars) becomes this host's vocabulary.
 */
export const host: Renderer.Host<Node> = {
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
    if (node.parent !== undefined) host.remove(node);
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
  elements: ["Minecraft"],
  controlled: new Set(),
  runsMounts: false,
};
