# minekube.com

This package (`apps/platform/website`) builds minekube.com, the product docs, blog and changelog, with Astro Starlight. Where each part lives is [README.md](README.md), "Where things live"; how a page is written is the docs' own voice, laid out like the Cloudflare developer docs (`src/sidebars.ts` says how).

- Docs change in the same commit as the code they describe.
- Code under our control is Effect TypeScript and lint-clean under the root `.oxlintrc.json` (`bun run check` at the repository root, after `bun run sync` here): the Worker (`worker/`), the scripts, the build's plugins (`src/plugins/`), the routes in `src/pages/` and `src/routeData.ts`. Code that runs in visitors' browsers (scenes, component scripts, Vue islands) keeps Effect out of the page bundles; its exceptions are the root config's overrides.
- `dist/` is the build's output, never source. Bun runs everything, Astro included (`bun --bun astro`).
- A product is the first segment of its URLs, with a sidebar in `src/sidebars.ts` and a YAML file in `src/content/directory/` that puts it in the header's product menu and on `/products/`. Only a product with real content gets one.

## Read next

| When you | Read |
|---|---|
| move, rename or remove a page or heading, or add a redirect | [references/urls.md](references/urls.md) |
| touch the changelog, the blog's or changelog's RSS, or another static-file link | [references/changelog-and-feeds.md](references/changelog-and-feeds.md) |
| change styles, motion, external hosts, the theme control or search | [references/front-end.md](references/front-end.md) |
| check a change, or call one done in production | [references/verify-and-deploy.md](references/verify-and-deploy.md) |

## Maintaining this file

Keep here what almost every session needs, and the rest in the reference that matches it. Do not repeat what the code shows; point to the authoritative file or command. Prefer rewriting or pruning entries over appending.
