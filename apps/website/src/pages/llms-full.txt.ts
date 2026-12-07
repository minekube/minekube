import type {APIRoute} from 'astro'
import {Array, Effect} from 'effect'
import {llmsPages, mdPath, runRoute, origin, toMarkdown} from '../plugins/llms'

export const GET: APIRoute = () =>
  runRoute(Effect.gen(function* () {
    const pages = yield* llmsPages
    const parts = yield* Effect.forEach(pages, (e) => Effect.map(toMarkdown(e), (markdown) => `---\nurl: ${origin}${mdPath(e.id)}\n---\n\n${markdown}`), {concurrency: 'unbounded'})
    return new Response(Array.join(parts, '\n'), {headers: {'content-type': 'text/plain; charset=utf-8'}})
  }))
