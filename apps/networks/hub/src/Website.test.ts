import { BunServices } from "@effect/platform-bun";
import { describe, expect, test } from "bun:test";
import { Array, Effect, FileSystem, Order, Record, String } from "effect";
import { docs, page, posts, site } from "./Website.ts";

const content = new URL("../../../platform/website/src/content/docs/", import.meta.url).pathname;

/** Runs `effect` on Bun's file system. */
const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem>) =>
  // oxlint-disable-next-line effecttsgo/strict-effect-provide -- each test is an entry point.
  Effect.runPromise(effect.pipe(Effect.provide(BunServices.layer)));

/** The blog's sources, keyed as Vite's import.meta.glob keys them. */
const sources = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const all = yield* fs.readDirectory(`${content}blog`);
  const files = Array.filter(all, (file) => String.endsWith(".md")(file));
  const read = yield* Effect.forEach(files, (file) => Effect.map(fs.readFileString(`${content}blog/${file}`), (text) => [`../../../platform/website/src/content/docs/blog/${file}`, text] as const), { concurrency: "unbounded" });
  return Record.fromEntries(read);
});

describe("the website in the hub", () => {
  test("lists the blog's published posts, newest first, drafts left out", () =>
    run(Effect.map(sources, (all) => {
      const listed = posts(all);
      expect(listed.length).toBeGreaterThan(0);
      for (const post of listed) {
        expect(post.title.length).toBeGreaterThan(0);
        expect(post.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(String.startsWith(`${site}/blog/`)(post.url)).toBe(true);
      }
      const dates = Array.map(listed, (post) => post.date);
      expect(dates).toEqual(Array.sort(dates, Order.flip(Order.String)));
      expect(Array.some(listed, (post) => String.endsWith("/the-new-minekube")(post.url))).toBe(false);
    })));

  test("reads a title in quotes, with an apostrophe", () => {
    const [post] = posts({ "x/blog/a.md": "---\ntitle: 'It''s here: \"mk\"'\ndate: 2026-01-02\n---\nbody" });
    expect(post).toEqual({ title: `It's here: "mk"`, date: "2026-01-02", url: `${site}/blog/a` });
  });

  test("links only to docs pages the website has", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      for (const { path } of Record.values(docs)) {
        const file = String.endsWith("/")(path) ? `${String.slice(path, 1)}index` : String.slice(path, 1);
        const found = yield* Effect.forEach(["md", "mdx"], (extension) => fs.exists(`${content}${file}.${extension}`), { concurrency: 2 });
        expect({ path, exists: Array.some(found, (exists) => exists) }).toEqual({ path, exists: true });
        expect(page(path)).toBe(`${site}${path}`);
      }
    })));
});
