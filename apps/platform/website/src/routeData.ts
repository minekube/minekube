import {defineRouteMiddleware, type StarlightRouteData} from '@astrojs/starlight/route-data'
import {Array, Option, String} from 'effect'
import {matches} from './text'

type TocItem = NonNullable<StarlightRouteData['toc']>['items'][number]

/** The badge texts ("Required", "Optional", ...) that the page's headings carry as a <Badge> or its span. */
const headingBadges = (body: string) =>
  Array.map(matches(/^#{2,4} .*?<(?:Badge[^>]*|span class="mk-badge[^"]*")>([^<]+)<\/(?:Badge|span)>/gm)(body), (m) => String.trim(m[1] ?? ''))

/** Drops a trailing badge text from each outline entry, so the outline shows only the heading text. */
const stripBadges = (badges: readonly string[], items: readonly TocItem[]) => {
  for (const item of items) {
    for (const badge of badges) {
      const text = String.trimEnd(item.text)
      if (String.endsWith(` ${badge}`)(text)) item.text = String.slice(0, -badge.length - 1)(text)
    }
    stripBadges(badges, item.children)
  }
}

// Blog posts are articles, not docs: one centred reading column, no docs sidebar and no outline.
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- Starlight's route middleware signature
export const onRequest = defineRouteMiddleware((context) => {
  const route = context.locals.starlightRoute
  // Shared pages have no product sidebar. The topics plugin otherwise leaves
  // its internal, numbered topic groups on excluded routes (changelog batches).
  if (!context.locals.starlightSidebarTopics.isPageWithTopic) route.hasSidebar = false
  if (String.startsWith('blog/')(route.id) && route.id !== 'blog/index') {
    route.hasSidebar = false
    route.toc = undefined
  }
  // The docs overview uses a wide layout like a docs home page, without the outline.
  if (route.id === 'connect/overview') route.toc = undefined
  // Headings may carry a <Badge> ("Required", "Optional", ...); the outline shows only the heading text.
  Option.map(Option.fromUndefinedOr(route.toc), (toc) => {
    const badges = headingBadges(route.entry.body ?? '')
    if (badges.length > 0) stripBadges(badges, toc.items)
  })
})
