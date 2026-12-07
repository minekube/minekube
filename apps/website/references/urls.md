# URLs are part of the contract

- `build.format: 'preserve'` in `astro.config.ts` and `src/plugins/index-pages.ts` reproduce the old VitePress file layout, and heading ids use the VitePress slug algorithm (`src/plugins/markdown.ts`), so existing `#anchors` resolve.
- When a heading is renamed, keep its old id as an empty `<a id="old-id"></a>` at the end of the heading line. Those empty anchors are links people still use, not leftovers; `src/plugins/llms.ts` strips them from the `.md` routes.
- A docs page that moves gets its old path in `src/redirects.ts`; any other removed or renamed path gets a 301 in the redirect map of `worker/Website.ts`, which takes `src/redirects.ts` in too.
- The Worker runs first for every request (`runWorkerFirst` in `infra/src/Website.ts`), so there is no `public/_redirects`, and a path in its map shadows any page or Astro `redirects` entry at that path. `bun run check:links` routes every link, old VitePress path, redirect and sitemap entry through it as production does.
