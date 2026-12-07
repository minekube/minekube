# Documentation Website

This website is built with [Astro Starlight](https://starlight.astro.build/),
a documentation framework on top of [Astro](https://astro.build/).

## Setup

The website is the monorepo's `apps/website` (`@minekube/website`). [Bun](https://bun.sh/)
installs its dependencies from the repository root and runs everything, Astro included
(`bun --bun astro`, in the package scripts):

```sh
$ bun install --frozen-lockfile
```

### Local Development

```sh
$ bun run dev
```

This starts a local development server at http://localhost:4321. Most changes
are reflected live without having to restart the server.

### Where things live

- `src/content/docs/` - every page: one folder per product, its first URL
  segment (`guide/` is Connect's docs, `games/` the Games landing and docs, then
  `networks/`, `relays/`, `identity/`, `accounts/`, `deployments/`, `clients/`,
  `cloud/`, `fundamentals/`, `api/`, `cli/`), `blog/`, `changelog/`, plus the
  Minekube home page (`index.mdx`), the Connect landing (`connect/index.mdx`),
  `products.mdx`, `plans.mdx` and `team.mdx`. Paths map 1:1 to URLs.
- `src/content/directory/` - the products, one YAML file each, with their groups
  (`src/directory.ts`); `src/sidebars.ts` has each product's sidebar and
  `src/redirects.ts` the pages that moved.
- `src/components/` - Starlight overrides (`Header`, `Head`, `PageTitle`,
  `MarkdownContent`, `Footer`, `Search`, `ThemeSwitch`), the landing pages
  (`MinekubeHome.astro` for `/`, `Home.astro` for `/connect/`, `GamesHome.astro`
  for `/games/`), changelog shell, blog list, team and the Vue components for
  plans, positions and the globe (`vue/`).
- `src/plugins/` - the build's own plugins, in Effect: `markdown.ts` (the
  markdown features kept from the VitePress site: `<!--@include: ./file.md-->`,
  `:::code-group`, `:::details[Title]`, `:::agent-prompt[Title]`,
  `<Badge type="tip|note|caution|danger">` and VitePress-compatible heading ids),
  `index-pages.ts` (the VitePress file layout), `inline-code.ts`,
  `connector-release.ts` (the latest Connect release, read once per build, for
  the download buttons) and `llms.ts` (the Markdown twins).
- `src/pages/` - `feed.rss`, `changelog.rss`, `llms.txt`, `llms-full.txt`, the
  per-page `.md` routes.
- `worker/` - the Cloudflare Worker in front of the site (`Website.ts`: every
  redirect, the old host, canonical `.html` URLs, `.md` content types and the
  branded 404) and the old developers site's redirect (`Developers.ts`).
  `infra/` deploys them (see Deployment).
- `public/` - static files served as-is (`_headers`, images). Redirects live in
  `worker/Website.ts`.

Search is [Algolia DocSearch](https://docsearch.algolia.com/) (index
`connect-minekube`), opened from `src/components/Search.astro` or with Ctrl/⌘ K
or `/`. Its script loads on first use. Algolia's crawler indexes the live site,
so search results show production content in every environment.

Asides use Starlight syntax: `:::note`, `:::tip`, `:::caution`, `:::danger`,
with an optional title in brackets (`:::tip[Title]`).

### Docs structure

The sidebar (`astro.config.ts`) follows the order a reader needs things, the same split
Cloudflare Docs and VitePress use:

- **Get started** - overview, quick start, downloads, joining. Enough to go from zero to a
  running server.
- **Connectors** - one page per Connector (Gate, Java plugin) plus an overview to choose.
- **Concepts** - how Connect works: tunnels, edge locations, protection. Explains, no steps.
- **Guides** - one task per page, titled by what the reader wants to do ("Use a custom
  domain"). Steps first, background after.
- **Reference** - lookup material: compatibility matrix, integration and API details.
- **About Connect** - background and plans (why, use cases, roadmap).

Page titles are short and in sentence case. URLs never change when a page moves group; if
a page must be renamed, keep the old URL working.

### Build and check

```sh
$ bun run check   # check:docs, build, check:links, check:crawler-records, check:changelog-layout
$ bun run test    # the Worker's routing and the scenes' timelines
```

The build generates the site into `dist/` with `/llms.txt`, `/llms-full.txt`,
and a Markdown `.md` route for every included documentation page. It then
validates that the LLM index only links to generated files (`check:llms`).
`check:links` routes every link, old VitePress path, redirect and sitemap entry
through `worker/Website.ts` as production does. The changelog layout check uses
an installed Chrome browser (or `CHROME_PATH`) to verify Cloudflare-style
entry-by-entry rail continuity, exact rail/node/date geometry, sticky
entry-date boundaries, product filtering, and the rail-free mobile layout
against the built site. `check:plugin-download` checks the live
`developers.minekube.com/connect/download` redirect.

The scripts and the build's plugins are Effect TypeScript, checked with the
rest of the monorepo by `bun run check` at the repository root, which needs
the content types from `bun run sync` (the build writes them too). CI runs the
root check and tests, builds the site and runs the checks above.

### Deployment

The site is a Cloudflare Worker with [Static
Assets](https://developers.cloudflare.com/workers/static-assets/), declared with
Alchemy in `infra/` (`infra/website.run.ts`, the stack `minekube-website`;
`infra/src/Website.ts`). `astro build` writes static files only; the Worker
(`worker/Website.ts`) runs first for every request, so it owns every redirect
(there is no `public/_redirects`), and Static Assets serve the files with
`public/_headers`. From `infra/`:

```sh
$ bun run website:staging:plan     # builds the site, then shows what would change
$ bun run website:staging:deploy   # https://staging.minekube.com
$ bun run website:plan             # production
$ bun run website:deploy           # production, only with the owner's go-ahead
```

Each script builds the site with `WEBSITE_STAGE` set to the stage; only the
`prod` build sends analytics. Validate a change on staging first, then deploy
production, and only with the owner's go-ahead. Production is a Worker of its
own on `minekube.com` (a zone route) and `www.minekube.com`, `minekube.dev` and
`www.minekube.dev` (custom domains, sent to the same page on `minekube.com`).
The old Connect site keeps `connect.minekube.com` with its own Worker until its
pages and dashboard move, and a path this site does not have answers 302 to the
same path there, as every `minekube.com` link did before. The Worker's
old-host redirects (the old home to `/connect/`, the Bedrock verifier metadata
kept on the old host, which the Connect plugin pins) are for the day it takes
that name over too; it must never serve both. The first production deploy
adopts the developers Worker Wrangler deployed before and the zone route
`minekube.com/*` (`--adopt`), which it points from the Worker that sent
`minekube.com` to `connect.minekube.com` to this one in one update. The same
stack deploys the
old developers site's redirect (`worker/Developers.ts`,
`redirect-minekube-developers` on `developers.minekube.com`): the Connect
plugin's older releases still download through
`developers.minekube.com/connect/download`. Deploys authenticate with the
Cloudflare profile Alchemy keeps in `~/.alchemy`; nothing here holds a token.

Search results come from Algolia's crawler, which reads the live production
site. Its configuration is kept in `algolia-crawler.config.js` and applied by
hand in the Algolia Crawler dashboard, which also holds the crawler's API key.
When the page markup changes, update the selectors in that file, paste it into
the dashboard, recrawl right after the production deploy, and check a few
queries.
