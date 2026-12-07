// Starlight renders every page through one [...slug] route, so with
// build.format 'preserve' connect/connectors/index.md lands in connect/connectors.html.
// Move those back to connect/connectors/index.html, the layout VitePress produced
// and the one Cloudflare serves at /connect/connectors/.
import {BunServices} from '@effect/platform-bun'
import type {AstroIntegration} from 'astro'
import {Array, Effect, FileSystem, Path, Schema} from 'effect'

/** A docs folder with an index page whose page the build did not write. */
export class IndexPageMissing extends Schema.TaggedError<IndexPageMissing, {readonly brand: unique symbol}>()('IndexPageMissing', {path: Schema.String}) {}

const moveIndexPages = Effect.fn('indexPages')(function* (dir: URL) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const out = yield* path.fromFileUrl(dir)
  // the build always runs from the website folder (the Astro project root)
  const docs = path.resolve('src/content/docs')
  const entries = yield* fs.readDirectory(docs, {recursive: true})
  const folders = yield* Effect.filter(entries, (entry) => Effect.map(fs.stat(path.join(docs, entry)), (info) => info.type === 'Directory'), {concurrency: 'unbounded'})
  for (const rel of folders) {
    const files = yield* fs.readDirectory(path.join(docs, rel))
    if (!Array.some(files, (f) => /^index\.mdx?$/.test(f))) continue
    const flat = path.join(out, `${rel}.html`)
    if (!(yield* fs.exists(flat))) return yield* IndexPageMissing.make({path: flat})
    yield* fs.makeDirectory(path.join(out, rel), {recursive: true})
    yield* fs.rename(flat, path.join(out, rel, 'index.html'))
  }
})

export function indexPages(): AstroIntegration {
  return {
    name: 'index-pages',
    hooks: {
      'astro:build:done': ({dir}) => Effect.runPromise(moveIndexPages(dir).pipe(Effect.provide(BunServices.layer))),
    },
  }
}
