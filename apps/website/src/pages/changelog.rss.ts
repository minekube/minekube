import rss from '@astrojs/rss'
import type {APIRoute} from 'astro'
import {getCollection, type CollectionEntry} from 'astro:content'
import {Array, Effect, Order, pipe, String} from 'effect'
import {runRoute, site} from '../plugins/llms'

// Feed readers drop unknown markup, which would silently lose the product and
// status markers, so badges are flattened to <strong> in the feed only.
const flatten = (html = '') => pipe(
  html,
  String.replace(/<!--[\s\S]*?-->/g, ''),
  String.replace(/<span class="mk-badge[^"]*">([\s\S]*?)<\/span>/g, '<strong>$1</strong>'),
)

/** Newest first; the content schema gives every changelog batch a date. */
const newestFirst = Order.flip(Order.mapInput(Order.Number, (e: CollectionEntry<'docs'>) => e.data.date?.getTime() ?? 0))

export const GET: APIRoute = () => runRoute(Effect.gen(function* () {
  const entries = yield* Effect.promise(() => getCollection('docs', (e) => String.startsWith('changelog/20')(e.id)))
  const batches = Array.sort(entries, newestFirst)
  return yield* Effect.promise(() => rss({
    title: 'Minekube Changelog',
    // Keep in sync with the scope wording in changelog/index.md.
    description: 'User-visible changes across the Minekube platform. Complete coverage for the Connect plugin, GeyserLite and Craftless since June 4, 2026; selective for Gate and the hosted Connect service.',
    site: `${site}/changelog/`,
    xmlns: {atom: 'http://www.w3.org/2005/Atom'},
    customData: `<atom:link href="${site}/changelog.rss" rel="self" type="application/rss+xml"/><language>en</language>`,
    items: Array.map(batches, (b) => ({
      title: b.data.title,
      link: `${site}/${b.id}`,
      pubDate: b.data.date,
      description: b.data.description,
      content: flatten(b.rendered?.html),
      author: 'Minekube',
    })),
  }))
}))
