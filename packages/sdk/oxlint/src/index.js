// @ts-check
/**
 * Minekube's Oxlint plugin, which `.oxlintrc.json` loads for Minekube and for every project `mk init` makes: how a
 * bundle reaches host classes on GraalJS. JavaScript, not TypeScript: Node.js, which runs Oxlint and editors'
 * Oxlint servers, strips no types from files in node_modules, where a project has this one.
 *
 * - `minekube/java-type`: `Java.type("fully.qualified.Name")` only as the initializer of a top-level `const`, with
 *   a string literal. At top level the lookup runs once, as the bundle loads, and the class is a constant after; in
 *   a function it runs on every call, in tick and chunk code too. The literal is what the class's types
 *   (`JavaClasses`) and an installation's allowlist read.
 * - `minekube/no-java-packages`: no `Packages.…` and no `java.…`, `javax.…`, `org.…`, `com.…`, `edu.…`, `net.…`
 *   package chains as values. GraalJS resolves them on every access, slower than a class from `Java.type`, and a
 *   typo gives an empty package object instead of an error. In type positions
 *   (`type Player = org.bukkit.entity.Player`) these names are the generated types, erased at build: allowed.
 */

/** @typedef {Parameters<import("oxlint/plugins-dev").RuleTester["run"]>[1]} Rule */
/** @typedef {Parameters<NonNullable<Rule["create"]>>[0]} Context */
/** @typedef {Parameters<Context["sourceCode"]["getScope"]>[0]} Node */
/** @typedef {ReturnType<Context["sourceCode"]["getScope"]>} Scope */

/**
 * `Java.type`, also written `Java["type"]`.
 * @param {Node} node
 */
const isJavaType = (node) =>
  node.type === "MemberExpression" &&
  node.object.type === "Identifier" && node.object.name === "Java" &&
  (node.computed
    ? node.property.type === "Literal" && node.property.value === "type"
    : node.property.type === "Identifier" && node.property.name === "type");

/**
 * Whether `node` is the initializer of a `const` the module declares at top level, exported or not.
 * @param {Node} node
 */
const isTopLevelConst = (node) => {
  const declarator = node.parent;
  if (declarator?.type !== "VariableDeclarator" || declarator.init !== node) return false;
  const declaration = declarator.parent;
  if (declaration?.type !== "VariableDeclaration" || declaration.kind !== "const") return false;
  const owner = declaration.parent;
  return owner?.type === "Program" || (owner?.type === "ExportNamedDeclaration" && owner.parent?.type === "Program");
};

/** @type {Rule} */
const javaType = {
  meta: {
    type: "problem",
    docs: { description: "Java.type only as the initializer of a top-level const, with a string literal." },
    messages: {
      topLevel: "Java.type here looks the class up on every call: declare it once at module top level, as `const Name = Java.type(\"fully.qualified.Name\")`.",
      literal: "Java.type takes the class's fully qualified name as a string literal: its types and an installation's allowlist read it.",
    },
  },
  create: (context) => ({
    MemberExpression: (node) => {
      if (!isJavaType(node)) return;
      const call = node.parent;
      // `Java.type` passed around or kept in a variable: each call of it is a lookup.
      if (call?.type !== "CallExpression" || call.callee !== node) return context.report({ node, messageId: "topLevel" });
      const [name, ...rest] = call.arguments;
      if (name?.type !== "Literal" || typeof name.value !== "string" || rest.length > 0) context.report({ node: call, messageId: "literal" });
      if (!isTopLevelConst(call)) context.report({ node: call, messageId: "topLevel" });
    },
  }),
};

/** GraalJS's package globals. */
const packageRoots = new Set(["Packages", "java", "javax", "javafx", "org", "com", "edu", "net"]);

/**
 * Whether `name` is declared in `scope` or a scope around it: then it is the file's own, not GraalJS's.
 * @param {Scope | null} scope
 * @param {string} name
 * @returns {boolean}
 */
const declared = (scope, name) => scope !== null && (scope.set.has(name) || declared(scope.upper, name));

/** @type {Rule} */
const noJavaPackages = {
  meta: {
    type: "problem",
    docs: { description: "No GraalJS package objects (`Packages`, `java.…`, `org.…`) as values." },
    messages: {
      packages: "`{{name}}.…` as a value is a GraalJS package object, resolved on every access, and a typo in it gives an empty package instead of an error: declare the class once at module top level, as `const Name = Java.type(\"fully.qualified.Name\")`. Types (`type Name = org.….Name`) stay as they are.",
    },
  },
  create: (context) => ({
    // Values only: in a type position the same chain is a TSQualifiedName, never a MemberExpression.
    MemberExpression: (node) => {
      const root = node.object;
      if (root.type !== "Identifier" || !packageRoots.has(root.name)) return;
      if (declared(context.sourceCode.getScope(root), root.name)) return;
      context.report({ node, messageId: "packages", data: { name: root.name } });
    },
  }),
};

export default {
  meta: { name: "minekube" },
  rules: { "java-type": javaType, "no-java-packages": noJavaPackages },
};
