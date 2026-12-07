import rss from '@astrojs/rss'
import type {APIRoute} from 'astro'
import {getCollection, type CollectionEntry} from 'astro:content'
import {Array, DateTime, Effect, Order, String} from 'effect'
import {runRoute, site} from '../plugins/llms'

const authorName = (author: CollectionEntry<'docs'>['data']['author']) =>
  author === undefined ? 'Minekube' : typeof author === 'string' ? author : author.name

const newestFirst = Order.flip(Order.mapInput(Order.Number, (e: CollectionEntry<'docs'>) => e.data.date?.getTime() ?? 0))

export const GET: APIRoute = () => runRoute(Effect.gen(function* () {
  const entries = yield* Effect.promise(() => getCollection('docs', (e) => String.startsWith('blog/')(e.id) && e.data.date !== undefined && e.data.draft !== true))
  const posts = Array.sort(entries, newestFirst)
  const now = yield* DateTime.now
  const year = DateTime.getPart(DateTime.setZone(now, DateTime.zoneMakeLocal()), 'year')
  return yield* Effect.promise(() => rss({
    title: 'The Minekube Blog',
    description: 'The official blog for the Minekube platform',
    site,
    xmlns: {atom: 'http://www.w3.org/2005/Atom'},
    customData: `<atom:link href="${site}/feed.rss" rel="self" type="application/rss+xml"/><language>en</language><copyright>Copyright (c) ${year}, Minekube and contributors</copyright><image><url>${site}/minekube-logo.png</url><title>The Minekube Blog</title><link>${site}</link></image>`,
    items: Array.map(posts, (p) => ({
      title: p.data.title,
      link: `${site}/${p.id}`,
      pubDate: p.data.date,
      description: p.data.description,
      content: p.rendered?.html,
      author: authorName(p.data.author),
      enclosure: p.data.imageUrl === undefined || p.data.imageUrl === '' ? undefined : {url: new URL(p.data.imageUrl, site).href, length: 0, type: String.endsWith('.png')(p.data.imageUrl) ? 'image/png' : 'image/jpeg'},
    })),
  }))
}))
