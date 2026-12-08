/**
 * Adds a part's resources to a project's `alchemy.run.ts`, as text placed where the parsed source says: the person's
 * own lines, comments and formatting stay as they are. The part's import goes after the last import, its lines before
 * the stack's `return`. When the file is not shaped as `mk init` writes it, closely enough to place them safely, the
 * exact lines to add instead, for the person to place.
 */
import { parse } from "@babel/parser";
import type { BlockStatement, CallExpression, Node, Program } from "@babel/types";
import { Array, Option, Order, Predicate, Result, String } from "effect";

/** What a part adds to the stack. */
export interface Addition {
  /** The import lines the stack's module needs for it. */
  readonly imports: ReadonlyArray<string>;
  /** The lines of the stack's generator, as they read at the indentation of its first statements. */
  readonly lines: ReadonlyArray<string>;
  /** The names the lines declare in the stack, and the imports, so the stack that has one already is left alone. */
  readonly declares: ReadonlyArray<string>;
}

/** The lines to add by hand, for a file mk cannot change safely. */
export const linesToAdd = (addition: Addition): ReadonlyArray<string> => [
  "// With the imports:",
  ...addition.imports,
  "// In the stack, before its return (after `const network`, which they use):",
  ...addition.lines,
];

/** What `mk` reads of a stack: where its generator and imports are. */
interface Stack {
  readonly program: Program;
  readonly body: BlockStatement;
}

const isCall = (node: Node | null | undefined): node is CallExpression => node?.type === "CallExpression";

/** The name a callee ends in: `Stack` of `Alchemy.Stack` and of `Stack`. */
const calleeName = (call: CallExpression): Option.Option<string> => {
  const { callee } = call;
  if (callee.type === "Identifier") return Option.some(callee.name);
  if (callee.type === "MemberExpression" && !callee.computed && callee.property.type === "Identifier") return Option.some(callee.property.name);
  return Option.none();
};

/** The body of the generator in `export default Alchemy.Stack(name, options, Effect.gen(function* () { ... }))`. */
const stackOf = (program: Program): Option.Option<BlockStatement> => {
  const exported = Array.findFirst(program.body, (node) => node.type === "ExportDefaultDeclaration");
  return Option.flatMap(exported, (node) => {
    if (node.type !== "ExportDefaultDeclaration" || !isCall(node.declaration) || !Option.contains(calleeName(node.declaration), "Stack")) return Option.none();
    const effect = Array.findLast(node.declaration.arguments, (argument): argument is CallExpression => isCall(argument) && Option.contains(calleeName(argument), "gen"));
    return Option.flatMap(effect, (call) => {
      const [generator] = call.arguments;
      return generator?.type === "FunctionExpression" && generator.generator ? Option.some(generator.body) : Option.none();
    });
  });
};

const parsed = (source: string): Option.Option<Stack> =>
  Option.flatMap(Result.getSuccess(Result.try(() => parse(source, { sourceType: "module", plugins: ["typescript"] }))), (file) =>
    Option.map(stackOf(file.program), (body) => ({ program: file.program, body })));

/** Every node below `node`, `node` first. */
const walk = (node: Node): ReadonlyArray<Node> => {
  // oxlint-disable-next-line effecttsgo/prefer-effect-record -- a syntax node is an interface, not a record, so Record.values does not take it.
  const values: ReadonlyArray<unknown> = Object.values(node);
  const children = Array.flatMap(values, (value) => (Array.isArray(value) ? value : [value]));
  return [node, ...Array.flatMap(Array.filter(children, (child): child is Node => Predicate.isObject(child) && "type" in child && typeof child.type === "string"), walk)];
};

/** The names the module declares: its imports, and the constants of the stack's generator. */
const declared = ({ program, body }: Stack): ReadonlyArray<string> => [
  ...Array.flatMap(program.body, (node) => (node.type === "ImportDeclaration" ? Array.map(node.specifiers, (specifier) => specifier.local.name) : [])),
  ...Array.flatMap(body.body, (statement) =>
    statement.type === "VariableDeclaration"
      ? Array.flatMap(statement.declarations, ({ id }) =>
        id.type === "Identifier"
          ? [id.name]
          : id.type === "ObjectPattern"
          ? Array.flatMap(id.properties, (property) => (property.type === "ObjectProperty" && property.value.type === "Identifier" ? [property.value.name] : []))
          : [])
      : []),
];

/** A platform resource the stack declares: `Minekube.Paper("Paper", { version: "26.3" })`, with what its call says literally. */
export interface DeclaredPlatform {
  readonly platform: "paper" | "minestom" | "velocity";
  /** The release's `version`, when it is a string literal in the call. */
  readonly version: Option.Option<string>;
  /** Its `build`, when the call pins one as a number literal. */
  readonly build: Option.Option<number>;
}

const platformsByName = { Paper: "paper", Minestom: "minestom", Velocity: "velocity" } as const;

/** The value of the property `name` of the object literal `node`, if the literal has it. */
const property = (node: Node | undefined, name: string): Option.Option<Node> =>
  node?.type !== "ObjectExpression"
    ? Option.none()
    : Option.map(
      Array.findFirst(node.properties, (each) => each.type === "ObjectProperty" && !each.computed && (each.key.type === "Identifier" ? each.key.name : each.key.type === "StringLiteral" ? each.key.value : "") === name),
      (found) => (found.type === "ObjectProperty" ? found.value : node),
    );

/**
 * The platforms the stack declares, by `Minekube.Paper(...)`, `Minekube.Minestom(...)` and `Minekube.Velocity(...)`,
 * each with the version and build its call writes as literals (`mk types` reads them), in the order of the source.
 */
export const declaredPlatforms = (source: string): ReadonlyArray<DeclaredPlatform> =>
  Option.match(parsed(source), {
    onNone: () => [],
    onSome: ({ body }) =>
      Array.flatMap(walk(body), (node) => {
        if (!isCall(node) || node.callee.type !== "MemberExpression" || node.callee.object.type !== "Identifier" || node.callee.object.name !== "Minekube") return [];
        const name = Option.getOrUndefined(calleeName(node));
        if (name !== "Paper" && name !== "Minestom" && name !== "Velocity") return [];
        const props = node.arguments[1];
        const version = Option.flatMap(property(props, "version"), (value) => (value.type === "StringLiteral" ? Option.some(value.value) : Option.none()));
        const build = Option.flatMap(property(props, "build"), (value) => (value.type === "NumericLiteral" ? Option.some(value.value) : Option.none()));
        return [{ platform: platformsByName[name], version, build }];
      }),
  });

/** The platforms the stack declares, once each. */
export const platformsIn = (source: string): ReadonlyArray<"paper" | "minestom" | "velocity"> =>
  Array.dedupe(Array.map(declaredPlatforms(source), ({ platform }) => platform));

interface Insertion {
  readonly at: number;
  readonly text: string;
}

/** The start of the line `index` is on. */
const lineStart = (source: string, index: number) =>
  String.lastIndexOf("\n")(String.slice(source, 0, index)).pipe(Option.match({ onNone: () => 0, onSome: (at) => at + 1 }));

/** The indentation of the line `index` is on, when only spaces come before it there. */
const indentAt = (source: string, index: number): Option.Option<string> => {
  const before = String.slice(source, lineStart(source, index), index);
  return String.trim(before) === "" ? Option.some(before) : Option.none();
};

/** Lines `lines` at `indent`, each ending in a newline; a blank line has no indentation. */
const block = (indent: string, lines: ReadonlyArray<string>) => Array.join(Array.map(lines, (line) => (line === "" ? "\n" : `${indent}${line}\n`)), "");

/** Where the imports go: after the line of the last one, which holds nothing else but a comment. */
const afterImports = (source: string, program: Program, imports: ReadonlyArray<string>): Option.Option<Insertion> =>
  Option.flatMap(Array.last(Array.filter(program.body, (node) => node.type === "ImportDeclaration")), (last) => {
    const end = last.end ?? 0;
    const rest = String.slice(source, end);
    const line = Option.getOrElse(Option.map(String.indexOf("\n")(rest), (at) => String.slice(rest, 0, at)), () => rest);
    const comment = Option.getOrElse(String.indexOf("//")(line), () => line.length);
    return String.trim(String.slice(line, 0, comment)) === "" && line.length < rest.length ? Option.some({ at: end + line.length + 1, text: block("", imports) }) : Option.none();
  });

/**
 * Where the stack's lines go: before its last `return` (and the comments above it, which are about the return), else
 * before the closing brace of the generator. The return and the brace must be on lines of their own.
 */
const beforeReturn = (source: string, { body }: Stack, lines: ReadonlyArray<string>): Option.Option<Insertion> => {
  const last = Array.last(body.body);
  const returned = Option.filter(last, (statement) => statement.type === "ReturnStatement");
  if (Option.isSome(returned)) {
    const statement = returned.value;
    const commented = Array.findFirst(statement.leadingComments ?? [], (comment) => Option.isSome(indentAt(source, comment.start ?? 0)));
    const from = Option.getOrElse(Option.map(commented, (comment) => comment.start ?? 0), () => statement.start ?? 0);
    return Option.map(indentAt(source, from), (indent) => {
      const at = lineStart(source, from);
      // A blank line after, and one before unless there is one already.
      const spaced = at === 0 || String.endsWith("\n\n")(String.slice(source, 0, at)) ? lines : ["", ...lines];
      return { at, text: block(indent, [...spaced, ""]) };
    });
  }
  const close = (body.end ?? 0) - 1;
  return Option.map(indentAt(source, close), (closing) => ({ at: lineStart(source, close), text: block(`${closing}  `, lines) }));
};

/** The insertions from the last to the first, so each one's position still holds. */
const apply = (source: string, insertions: ReadonlyArray<Insertion>) =>
  Array.reduce(Array.sort(insertions, Order.flip(Order.mapInput(Order.Number, (insertion: Insertion) => insertion.at))), source, (text, { at, text: added }) =>
    `${String.slice(text, 0, at)}${added}${String.slice(text, at)}`);

/**
 * `source` with `addition`: its imports after the last import, its lines before the stack's `return`. Fails with the
 * lines to add by hand when the source does not parse as a stack, lacks the `Minekube` import or the `network` the
 * lines use, already declares a name they declare, or holds a `return` or an import that shares its line with code.
 */
export const addToStack = ({ source, addition }: { readonly source: string; readonly addition: Addition }): Result.Result<string, ReadonlyArray<string>> => {
  const fail = Result.fail(linesToAdd(addition));
  const found = parsed(source);
  if (Option.isNone(found)) return fail;
  const names = declared(found.value);
  if (!Array.contains(names, "Minekube") || !Array.contains(names, "network") || Array.some(addition.declares, (name) => Array.contains(names, name))) return fail;
  const insertions = Option.all([afterImports(source, found.value.program, addition.imports), beforeReturn(source, found.value, addition.lines)]);
  return Option.match(insertions, { onNone: () => fail, onSome: (list) => Result.succeed(apply(source, list)) });
};
