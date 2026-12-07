# The changelog and the feeds

## Changelog

`/changelog/` is `src/content/docs/changelog/index.md` (the standing header, which owns the entry policy) with dated batch files such as `2026-12-03.md` pulled in by `<!--@include: ./2026-12-03.md-->`. A batch's filename and its frontmatter `date` are its **publication** date, not the end of what it covers; the covered range is in its title. If a batch slips, rename the file, its `date` and its include line together.

Load-bearing, not style:

- **Every entry is one long source line.** Entries start with `<Badge>` tags, and `src/components/ChangelogShell.astro` splits each list item into title, pills and body: keep entries unwrapped. Verify by reading the built HTML, never the markdown.
- **The RSS link is a raw `<a target="_blank">`**, so it opens the feed file rather than navigating the docs page.
- **A release page that exists is not a build you can download.** An `Upgrade` badge linking a tag with zero release assets is a dead end no link check catches, as the tag URL returns 200. Check first: `gh api repos/<owner>/<repo>/releases/tags/<tag> --jq '[.assets[]] | length'`. If it is 0, name the closest later release that has assets and contains the change (`gh api repos/<owner>/<repo>/compare/<tag>...<newer>` reporting `ahead` proves it).

`scripts/check-changelog-layout.ts` (`bun run check:changelog-layout`) measures the built changelog in real Chrome: the entry-by-entry rail, segment and node alignment, sticky entry dates, filtering and the rail-free mobile layout. Do not replace it with source-string or screenshot-only assertions. The retired `/guide/changelog` 301s from `worker/Website.ts`.

## Feeds and static-file links

`src/pages/feed.rss.ts` writes `/feed.rss` (the blog), `src/pages/changelog.rss.ts` `/changelog.rss` from `changelog/20*.md`; `public/_headers` serves both as `application/rss+xml`.

- Prefer a real browser click test over HTML inspection alone, and check the built site, staging and, when the task is production-facing, production: `https://minekube.com/feed.rss` and `https://minekube.com/changelog.rss` answer `content-type: application/rss+xml`, and every visible RSS control lands on its `.rss` URL, not a `.rss.html` route.
- **Badges must survive into feeds.** Feed readers strip unknown markup, so `changelog.rss.ts` flattens `.mk-badge` spans to `<strong>`: keep that when adding markup to feed-rendered pages. It fails silently: the page looks right and only the feed is wrong.
- **A feed's channel description is its own honesty surface.** Subscribers see it once and never the page's scope wording, so correct a scope or coverage claim in both in the same change.
