// The latest Connect release, read once per build: the integration hands it to the pages as
// `virtual:minekube/connector-release` (src/connector-release.ts), and the remark plugin fills it into the download
// buttons that Markdown pages write by hand (the Downloads page): <small data-connector-meta="connect-spigot.jar"></small>
// becomes <small>v0.16.0 · 59 MB</small>. When GitHub was unreachable, the line is left out.
import {Array, Console, Effect, Option, Record, Schema, String} from 'effect'
import type {AstroIntegration} from 'astro'
import {FetchHttpClient, HttpClient} from 'effect/http'
import {describeRelease, platforms, releaseUrl, type Release} from '../connector'
import {replaceWith} from '../text'

const files = Array.filter(Array.map(platforms, (p) => p.file), (file) => file !== '')

// Read from the public release pages rather than the GitHub API, which allows only 60 requests an hour per address:
// the latest release redirects to its tag, and each file's download answers with its size.
const readVersion = HttpClient.head('https://github.com/minekube/connect-java/releases/latest').pipe(
  Effect.provideService(FetchHttpClient.RequestInit, {redirect: 'manual'}),
  Effect.map((response) => Option.getOrElse(Option.flatMap(String.match(/\/tag\/v?([^/]+)$/)(response.headers.location ?? ''), (m) => Option.fromUndefinedOr(m[1])), () => '')),
  Effect.orElseSucceed(() => ''),
)

const readSize = (file: string) =>
  HttpClient.head(`${releaseUrl}/${file}`).pipe(
    Effect.map((response) => {
      const size = globalThis.Number(response.headers['content-length'])
      return response.status >= 200 && response.status < 300 && size > 0 ? Option.some([file, size] as const) : Option.none()
    }),
    Effect.orElseSucceed(() => Option.none()),
  )

const loadRelease = Effect.gen(function* () {
  const [version, sizes] = yield* Effect.all([readVersion, Effect.forEach(files, readSize, {concurrency: 'unbounded'})], {concurrency: 'unbounded'})
  const release: Release = {version, sizes: Record.fromEntries(Array.getSomes(sizes))}
  // Say so in the build log when a lookup failed, so a button without its version or size never ships unnoticed.
  const missing = [...(version === '' ? ['version'] : []), ...Array.map(Array.filter(files, (file) => release.sizes[file] === undefined), (file) => `size of ${file}`)]
  if (missing.length > 0) yield* Console.warn(`[connector] could not read the latest release (${Array.join(missing, ', ')}); the download buttons leave it out`)
  return release
})

/** The release, looked up on first use and then remembered for the build. */
const release = Effect.runSync(Effect.cached(loadRelease))
const runRelease = <A, E>(use: (release: Release) => Effect.Effect<A, E>) => Effect.runPromise(Effect.flatMap(release, use).pipe(Effect.provide(FetchHttpClient.layer)))

const virtualId = 'virtual:minekube/connector-release'

const encodeRelease = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))

/** Serves `virtual:minekube/connector-release` to the pages: the release as a module. */
export const connectorRelease = (): AstroIntegration => ({
  name: 'minekube-connector-release',
  hooks: {
    'astro:config:setup': ({updateConfig}) => {
      updateConfig({
        vite: {
          plugins: [{
            name: 'minekube-connector-release',
            resolveId: (source: string) => (source === virtualId ? `\0${virtualId}` : undefined),
            load: (id: string) => (id === `\0${virtualId}` ? runRelease((r) => Effect.map(Effect.orDie(encodeRelease(r)), (json) => `export default ${json}`)) : undefined),
          }],
        },
      })
    },
  },
})

type Node = {type: string; value?: string; children?: Node[]}
const slot = /<small data-connector-meta="([^"]+)"><\/small>/g

/** Fills the release's version and size into `<small data-connector-meta="file"></small>` in Markdown pages. */
export function remarkConnectorMeta() {
  const walk = (fileMeta: (file: string) => string) => (n: Node) => {
    if (n.type === 'html' && n.value !== undefined && String.includes('data-connector-meta')(n.value)) {
      n.value = replaceWith(slot, (_, file) => (fileMeta(file ?? '') === '' ? '' : `<small>${fileMeta(file ?? '')}</small>`))(n.value)
    }
    for (const child of n.children ?? []) walk(fileMeta)(child)
  }
  return (tree: Node) => runRelease((r) => Effect.sync(() => walk(describeRelease(r).fileMeta)(tree)))
}
