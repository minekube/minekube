/**
 * Adds a part's bundle, platform version and fixed instance to a project's `vite.config.ts`, as text placed where
 * the parsed source says: the person's own lines, comments and formatting stay as they are. When the file is not
 * shaped as `mk init` writes it, closely enough to place them safely, the lines to add instead.
 */
import { parse } from "@babel/parser";
import type { Node, ObjectExpression, ObjectMethod, ObjectProperty, SpreadElement } from "@babel/types";
import { Array, Option, Order, Result, String } from "effect";

/** What a part adds to `minekube({ ... })`. */
export interface Addition {
  readonly bundle: string;
  readonly platform: "paper" | "velocity";
  readonly entry: string;
  readonly version: string;
  /** A fixed instance, for a game: its name and its spec's lines, the first `name: {`. */
  readonly instance: Option.Option<{ readonly name: string; readonly lines: ReadonlyArray<string> }>;
}

/** The comment above the platform versions, written with the first one. */
const versionsComment = [
  "// The platform versions the bundles are built for: types/ has their API (mk types), the dev server runs them,",
  "// and mk deploy warns about servers that run another. Change one on purpose, then let bun run check show what broke.",
];

/** The comment above the fixed instances, written with the first one. */
const instancesComment = [
  "// Servers the network's host runs, so the game needs none of your own: mk deploy and mk dev ensure them,",
  "// stopped. A player's login wakes one, and src/sleep.ts stops it again once no player has been on it for 10 minutes.",
];

const versioned = ["paper", "velocity", "minestom"];

const bundleLine = (addition: Addition) => `"${addition.bundle}": { platform: "${addition.platform}", entry: "${addition.entry}" },`;
const versionLine = (addition: Addition) => `${addition.platform}: { version: "${addition.version}" },`;

/** The lines to add by hand, for a file mk cannot change safely. */
export const linesToAdd = (addition: Addition): ReadonlyArray<string> => [
  "// In bundles:",
  bundleLine(addition),
  "// Next to bundles, unless the project names this platform's version already:",
  versionLine(addition),
  ...Option.match(addition.instance, {
    onNone: () => [],
    onSome: ({ lines }) => ["// In instances, which you add next to bundles if there is none:", ...lines],
  }),
];

type Member = ObjectProperty | ObjectMethod | SpreadElement;

const keyOf = (member: Member): Option.Option<string> => {
  if (member.type !== "ObjectProperty" || member.computed) return Option.none();
  if (member.key.type === "Identifier") return Option.some(member.key.name);
  if (member.key.type === "StringLiteral") return Option.some(member.key.value);
  return Option.none();
};

const property = (object: ObjectExpression, name: string): Option.Option<ObjectProperty> =>
  Array.findFirst(object.properties, (member): member is ObjectProperty => member.type === "ObjectProperty" && Option.contains(keyOf(member), name));

const objectValue = (member: ObjectProperty): Option.Option<ObjectExpression> =>
  member.value.type === "ObjectExpression" ? Option.some(member.value) : Option.none();

/** The options object of `minekube(...)` in `export default defineConfig({ plugins: [...] })`, or `export default { ... }`. */
const minekubeOptions = (program: ReadonlyArray<Node>): Option.Option<ObjectExpression> => {
  const exported = Array.findFirst(program, (node) => node.type === "ExportDefaultDeclaration");
  return Option.flatMap(exported, (node) => {
    if (node.type !== "ExportDefaultDeclaration") return Option.none();
    const declaration = node.declaration;
    const config = declaration.type === "ObjectExpression"
      ? Option.some(declaration)
      : declaration.type === "CallExpression" && declaration.callee.type === "Identifier" && declaration.callee.name === "defineConfig" && declaration.arguments[0]?.type === "ObjectExpression"
      ? Option.some(declaration.arguments[0])
      : Option.none();
    return Option.flatMap(Option.flatMap(config, (object) => property(object, "plugins")), (plugins) => {
      if (plugins.value.type !== "ArrayExpression") return Option.none();
      const call = Array.findFirst(plugins.value.elements, (element) =>
        element?.type === "CallExpression" && element.callee.type === "Identifier" && element.callee.name === "minekube");
      return Option.flatMap(call, (element) =>
        element?.type === "CallExpression" && element.arguments[0]?.type === "ObjectExpression" ? Option.some(element.arguments[0]) : Option.none());
    });
  });
};

/** The options of `minekube(...)` in `source`, when it parses and is shaped as `mk init` writes it. */
const optionsIn = (source: string): Option.Option<ObjectExpression> =>
  Option.flatMap(Result.getSuccess(Result.try(() => parse(source, { sourceType: "module", plugins: ["typescript"] }))), (file) => minekubeOptions(file.program.body));

/** The names of the bundles `source` names, as far as it can be read. */
export const bundlesIn = (source: string): ReadonlyArray<string> =>
  Option.match(Option.flatMap(Option.flatMap(optionsIn(source), (options) => property(options, "bundles")), objectValue), {
    onNone: () => [],
    onSome: (bundles) => Array.flatMap(bundles.properties, (member) => Option.toArray(keyOf(member))),
  });

interface Insertion {
  readonly at: number;
  readonly text: string;
}

/** The start of the line `index` is on. */
const lineStart = (source: string, index: number) => String.lastIndexOf("\n")(String.slice(source, 0, index)).pipe(Option.match({ onNone: () => 0, onSome: (at) => at + 1 }));

/** The indentation of the line `index` is on, when only spaces come before it there. */
const indentAt = (source: string, index: number): Option.Option<string> => {
  const before = String.slice(source, lineStart(source, index), index);
  return String.trim(before) === "" ? Option.some(before) : Option.none();
};

/**
 * Where a line goes after `node`, a member of an object: after its comma and the rest of its line, which must hold
 * nothing else but a comment. Adds the comma it lacks.
 */
const after = (source: string, node: Node): Option.Option<ReadonlyArray<Insertion>> => {
  const end = node.end ?? 0;
  const rest = String.slice(source, end);
  const line = Option.getOrElse(Option.map(String.indexOf("\n")(rest), (at) => String.slice(rest, 0, at)), () => rest);
  // What follows on its line, but for a comment there, which stays where it is.
  const comment = Option.getOrElse(String.indexOf("//")(line), () => line.length);
  const trimmed = String.trim(String.slice(line, 0, comment));
  const next = end + line.length + 1;
  if (trimmed === ",") return Option.some([{ at: next, text: "" }]);
  if (trimmed === "") return Option.some([{ at: end, text: "," }, { at: next, text: "" }]);
  return Option.none();
};

/** Lines `lines` indented by `indent`, each ending in a newline. */
const block = (indent: string, lines: ReadonlyArray<string>) => Array.join(Array.map(lines, (line) => `${indent}${line}\n`), "");

/** Inserts into an object whose closing brace is on a line of its own, after its last member. */
const intoObject = (source: string, object: ObjectExpression, lines: ReadonlyArray<string>): Option.Option<ReadonlyArray<Insertion>> => {
  const close = (object.end ?? 0) - 1;
  return Option.flatMap(indentAt(source, close), (closing) => {
    const indent = `${closing}  `;
    const last = Array.last(object.properties);
    const at = lineStart(source, close);
    return Option.match(last, {
      onNone: () => Option.some([{ at, text: block(indent, lines) }]),
      onSome: (member) =>
        Option.map(after(source, member), (insertions) =>
          Array.map(insertions, (insertion) => (insertion.text === "" ? { at: insertion.at, text: block(indent, lines) } : insertion))),
    });
  });
};

/** Inserts lines after `member` of an object, at its indentation. */
const afterMember = (source: string, member: Node, lines: ReadonlyArray<string>): Option.Option<ReadonlyArray<Insertion>> =>
  Option.flatMap(indentAt(source, member.start ?? 0), (indent) =>
    Option.map(after(source, member), (insertions) =>
      Array.map(insertions, (insertion) => (insertion.text === "" ? { at: insertion.at, text: block(indent, lines) } : insertion))));

/** The insertions from the last to the first, so each one's position still holds. */
const apply = (source: string, insertions: ReadonlyArray<Insertion>) =>
  Array.reduce(Array.sort(insertions, Order.flip(Order.mapInput(Order.Number, (insertion: Insertion) => insertion.at))), source, (text, { at, text: added }) =>
    `${String.slice(text, 0, at)}${added}${String.slice(text, at)}`);

/**
 * `source` with `addition`: the bundle last in `bundles`; the version after the last platform version, else after
 * `bundles` with its comment; a game's fixed instance in `instances`, else in new `instances` after the versions. The
 * version and the instance are left out when the project has them already. Fails with the lines to add by hand.
 */
export const addToConfig = ({ source, addition }: { readonly source: string; readonly addition: Addition }): Result.Result<string, ReadonlyArray<string>> => {
  const fail = Result.fail(linesToAdd(addition));
  const found = optionsIn(source);
  if (Option.isNone(found)) return fail;
  const options = found.value;
  const bundles = Option.flatMap(property(options, "bundles"), objectValue);
  if (Option.isNone(bundles)) return fail;
  if (Option.isSome(property(bundles.value, addition.bundle))) return fail;
  const insertions: Array<Option.Option<ReadonlyArray<Insertion>>> = [intoObject(source, bundles.value, [bundleLine(addition)])];
  const versions = Array.filter(options.properties, (member) => Option.exists(keyOf(member), (key) => versioned.includes(key)));
  const named = Option.isSome(property(options, addition.platform));
  const instances = Option.flatMap(addition.instance, (instance) => {
    const existing = property(options, "instances");
    if (Option.isNone(existing)) return Option.some({ instance, into: Option.none<ObjectExpression>() });
    const object = objectValue(existing.value);
    // An instance of that name, or instances not written as an object: the project has its own; leave them be.
    if (Option.isNone(object) || Option.isSome(property(object.value, instance.name))) return Option.none();
    return Option.some({ instance, into: object });
  });
  // The version, and new instances with it, after the last version, else after bundles.
  const newInstances = Option.match(instances, {
    onNone: () => [],
    onSome: ({ instance, into }) => (Option.isNone(into) ? [...instancesComment, "instances: {", ...Array.map(instance.lines, (line) => `  ${line}`), "},"] : []),
  });
  const afterVersions = [...(named ? [] : [...(versions.length === 0 ? versionsComment : []), versionLine(addition)]), ...newInstances];
  if (afterVersions.length > 0) {
    const anchor: Option.Option<Node> = Option.orElse(Array.last(versions), () => property(options, "bundles"));
    insertions.push(Option.flatMap(anchor, (member) => afterMember(source, member, afterVersions)));
  }
  if (Option.isSome(instances) && Option.isSome(instances.value.into)) insertions.push(intoObject(source, instances.value.into.value, instances.value.instance.lines));
  const all = Option.all(insertions);
  return Option.match(all, { onNone: () => fail, onSome: (list) => Result.succeed(apply(source, Array.flatten(list))) });
};
