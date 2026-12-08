import { Array, Option, Order, Record, String } from "effect";

// What the hub shows of the Minekube website, with no server in sight: the blog's newest posts and the docs pages it
// links to, from the website's own sources in this repository (apps/platform/website/src/content/docs). The game hands this
// module the sources as Vite read them when it built the bundle, so a post shows in the hub once it is deployed with
// it; Bun hands the tests the same files.

/** Where the website is served, as apps/platform/website's `site`. */
export const site = "https://minekube.com";

/** A post of the website's blog, as the hub shows it. */
export interface Post {
  /** Its title, as on the blog. */
  readonly title: string;
  /** The day it is dated, `YYYY-MM-DD`, as its frontmatter has it or the start of its timestamp. */
  readonly date: string;
  readonly url: string;
}

/** A frontmatter value as YAML writes a plain string: bare, in double quotes, or in single quotes with `''` for `'`. */
const unquote = (value: string): string => {
  const trimmed = String.trim(value);
  if (String.startsWith("'")(trimmed) && String.endsWith("'")(trimmed)) return String.replaceAll(String.slice(trimmed, 1, -1), "''", "'");
  if (String.startsWith('"')(trimmed) && String.endsWith('"')(trimmed)) return String.slice(trimmed, 1, -1);
  return trimmed;
};

/** The value of `key` in the frontmatter of `source`, the lines between its first two `---`. */
const field = (source: string, key: string): Option.Option<string> => {
  const [, frontmatter = ""] = String.split(source, "---");
  return Array.findFirst(String.split(frontmatter, "\n"), (line) => String.startsWith(`${key}:`)(line)).pipe(
    Option.map((line) => unquote(String.slice(line, key.length + 1))),
  );
};

/**
 * The blog's published posts, newest first, from its sources by path (`.../blog/<slug>.md`, as Vite's
 * `import.meta.glob` keys them): a draft, or a source without a title or date, is not one.
 */
export const posts = (sources: Readonly<Record<string, string>>): ReadonlyArray<Post> =>
  Array.sort(
    Array.flatMap(Record.toEntries(sources), ([path, source]): ReadonlyArray<Post> => {
      const slug = String.replace(/\.mdx?$/, "")(Option.getOrElse(Array.last(String.split(path, "/")), () => ""));
      if (slug === "index" || Option.getOrElse(field(source, "draft"), () => "false") === "true") return [];
      return Option.match(Option.all({ title: field(source, "title"), date: field(source, "date") }), {
        onNone: () => [],
        onSome: ({ title, date }) => [{ title, date: String.slice(date, 0, 10), url: `${site}/blog/${slug}` }],
      });
    }),
    Order.flip(Order.mapInput(Order.String, (post: Post) => post.date)),
  );

/** The docs pages the hub links to: where to start, and the page on `mk login`. */
export const docs = {
  start: { label: "Get started", path: "/networks/get-started" },
  games: { label: "Minekube Games", path: "/games/overview" },
  login: { label: "mk login", path: "/cli/" },
  blog: { label: "Blog", path: "/blog/" },
} as const;

/** The address of a docs page: as the website serves it, a directory with its index page ends in a slash. */
export const page = (path: string) => `${site}${path}`;
