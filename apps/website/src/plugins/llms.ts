import {BunServices} from '@effect/platform-bun'
import {getCollection, type CollectionEntry} from 'astro:content'
import {Array, Effect, Option, Order, Path, pipe, Record, String} from 'effect'
import {expandIncludes} from './markdown'
import {gamesLandingMarkdown, heroFlowLabel} from '../games-landing'
import {platforms, releaseUrl} from '../connector'
import {matches, replaceWith} from '../text'
import {agentLabel} from '../scenes/agent'
import {replayLabel} from '../scenes/replay'
import {routeLabel} from '../scenes/route'
import {swapLabel} from '../scenes/swap'
import {cloud, cloudSidebar, connectNetworks, gamesSidebar} from '../sidebars'

// A scene on a page is a short film; its Markdown twin says in words what it shows.
const sceneLabels: Record.ReadonlyRecord<string, string> = {SwapScene: swapLabel, ReplayScene: replayLabel, AgentScene: agentLabel, RouteScene: routeLabel}

export const site = 'https://minekube.com'

// Same exclusions as the old vitepress-plugin-llms config: dated changelog
// partials, and placeholder or duplicate pages (include fragments are _-prefixed,
// so they are no pages at all). MDX pages that
// are only components (the two home pages, plans, team, blog index) carry no prose.
const ignore = [/^design\//, /^changelog\/20/, /^guide\/downloads$/, /^(index|connect|plans|team|blog|404)$/]

/** Whether a page has a generated .md route (same rule as llmsPages). */
export const isLlmsPage = (id: string) => id !== '' && !Array.some(ignore, (r) => r.test(id))

const byId = Order.mapInput(Order.String, (e: CollectionEntry<'docs'>) => e.id)

/** Every docs page with a Markdown twin, by id. */
export const llmsPages = Effect.map(
  Effect.promise(() => getCollection('docs')),
  (docs) => Array.sort(Array.filter(docs, (e) => e.data.draft !== true && isLlmsPage(e.id)), byId),
)

/** Runs a route's work for Astro, which calls `GET` and `getStaticPaths` and awaits what they return. */
export const runRoute = <A, E>(effect: Effect.Effect<A, E, BunServices.BunServices>) =>
  Effect.runPromise(Effect.provide(effect, BunServices.layer))

export const mdPath = (id: string) => `/${id}.md`

const stripTags = (s: string) =>
  pipe(s, String.replace(/<[^>]+>/g, ' '), String.replace(/&amp;/g, '&'), String.replace(/&lt;/g, '<'), String.replace(/&gt;/g, '>'), String.replace(/\s+/g, ' '), String.trim)

const lines = (items: readonly string[]) => Array.join(items, '\n')

/** The site's HTML blocks in content (diagrams, download cards, setup cards) as plain Markdown. */
const flattenHtml = (src: string) => pipe(
  src,
  // an address kept on one line is plain inline code in Markdown
  String.replace(/<code class="mk-nowrap">([^<]+)<\/code>/g, '`$1`'),
  // a badge written as its span (MDX pages)
  String.replace(/<span class="mk-badge[^"]*">([^<]+)<\/span>/g, '**$1**'),
  // the connector download picker: one link per platform
  replaceWith(/<div class="not-content mk-qs-dl"><ConnectorDownload [^>]*\/><\/div>/g, () =>
    lines(Array.map(platforms, (p) => p.file !== '' ? `- [${p.name}: ${p.file}](${releaseUrl}/${p.file})` : `- [${p.name}: built in, enable Connect in Gate](https://gate.minekube.com/guide/connect)`))),
  // architecture diagrams: their description
  replaceWith(/<div class="mk-arch-wrap[^"]*">[\s\S]*?aria-label="([^"]+)"[\s\S]*?\n<\/div>\n<\/div>/g, (_, label) => `> Diagram: ${String.replace(/’/g, "'")(label ?? '')}`),
  // timelines: one list item per dated stop
  replaceWith(/<ol class="mk-timeline[^"]*"[^>]*aria-label="([^"]+)"[^>]*>\n([\s\S]*?)\n<\/ol>/g, (_, label, stops) =>
    `> Timeline: ${label}\n\n` + lines(Array.map(matches(/<time[^>]*>([^<]+)<\/time><strong>([\s\S]*?)<\/strong><span class="t-note">([\s\S]*?)<\/span>/g)(stops ?? ''), (m) =>
      pipe(`- ${m[1]}: ${stripTags(m[2] ?? '')}. ${stripTags(m[3] ?? '')}`, String.replace(/[“”]/g, '"'), String.replace(/’/g, "'"))))),
  // download rows: a list of links
  replaceWith(/<div class="mk-dl-rows[^"]*">\n([\s\S]*?)\n<\/div>/g, (_, rows) =>
    lines(Array.map(matches(/<span class="t"><strong>([^<]+)<\/strong><small>([\s\S]*?)<\/small><\/span><a [^>]*href="([^"]+)"/g)(rows ?? ''), (m) => `- [${m[1]}: ${stripTags(m[2] ?? '')}](${m[3]})`))),
  // setup cards: a heading per setup with its answers as a list
  replaceWith(/<div class="mk-setups[^"]*">\n([\s\S]*?)\n<\/div>/g, (_, cards) =>
    Array.join(Array.map(matches(/<p class="mk-setup-title">([\s\S]*?)<\/p><dl>([\s\S]*?)<\/dl>/g)(cards ?? ''), (m) =>
      `**${stripTags(m[1] ?? '')}**\n\n` + lines(Array.map(matches(/<dt>([\s\S]*?)<\/dt><dd>([\s\S]*?)<\/dd>/g)(m[2] ?? ''), (d) => `- ${stripTags(d[1] ?? '')}: ${stripTags(d[2] ?? '')}`))), '\n\n')),
  // the Games picture and the call-to-action buttons
  String.replace(/^<div class="mk-stage not-content"><GamesStage \/><\/div>$/gm, `> Diagram: ${heroFlowLabel}`),
  replaceWith(/^<(\w+Scene)\b[^>]*\/>$/gm, (line, name) => Option.match(Record.get(sceneLabels, name ?? ''), {onNone: () => line, onSome: (label) => `> Scene: ${label}`})),
  replaceWith(/<div class="mk-ctas">([\s\S]*?)<\/div>/g, (_, links) =>
    Array.join(Array.map(matches(/<LinkButton href="([^"]+)"[^>]*>([^<]+)<\/LinkButton>/g)(links ?? ''), (m) => `[${m[2]}](${m[1]})`), ' · ')),
  // layout wrappers around plain markdown keep only their content
  String.replace(/<div class="mk-levels[^"]*">\n([\s\S]*?)\n<\/div>/g, '$1'),
  String.replace(/<p class="mk-legal">([\s\S]*?)<\/p>/g, '$1'),
  // inline images in lists (location flags) carry no information
  String.replace(/<img [^>]*\/?>\s*/g, ''),
)

/** `:::note[Title]` and its body as a quote. */
const aside = (kind: string, title: string | undefined, inner: string) =>
  `> **${title === undefined || title === '' ? String.capitalize(kind) : title}:**\n` +
  lines(Array.map(String.split(String.trimEnd(inner), '\n'), (l) => (l !== '' ? `> ${l}` : '>')))

interface SidebarItem {
  readonly label: string
  readonly link?: string
  readonly badge?: {readonly text: string}
  readonly items?: ReadonlyArray<SidebarItem>
}

const sidebarGroups: ReadonlyArray<SidebarItem> = Array.filter(
  [connectNetworks, ...gamesSidebar, {label: cloud.label, items: cloudSidebar}] as ReadonlyArray<SidebarItem>,
  (group) => group.items !== undefined,
)

const cleanLink = (link: string) => String.replace(/^\/|\/$/g, '')(link)

/** A Connect, Games or Cloud section's pages, as the DirectoryListing component shows them: a link list from the sidebar. */
const directoryListing = (id: string, section: string | undefined) => {
  const page = String.replace(/\/index$/, '')(id)
  const group = Array.findFirst(sidebarGroups, (g) =>
    section !== undefined ? g.label === section : Array.some(g.items ?? [], (i) => cleanLink(i.link ?? '') === page))
  const items = Option.match(group, {onNone: () => [], onSome: (g) => g.items ?? []})
  const listed = Array.filter(items, (i) => i.link !== undefined && cleanLink(i.link) !== page && i.label !== 'Overview')
  return lines(Array.map(listed, (i) => `- [${i.label}](${i.link})${i.badge !== undefined ? ` (${i.badge.text})` : ''}`))
}

/** Plain markdown for LLM routes: includes expanded, components flattened. */
export const toMarkdown = Effect.fn('toMarkdown')(function* (e: CollectionEntry<'docs'>) {
  // the Games landing is a component; its twin is written from the same words
  if (e.id === 'games') return gamesLandingMarkdown(site)
  const path = yield* Path.Path
  const expanded = yield* expandIncludes(e.body ?? '', path.resolve(e.filePath ?? ''))
  const body = pipe(
    flattenHtml(expanded),
    // a section's listing becomes its link list
    replaceWith(/^<DirectoryListing(?:\s+section="([^"]+)")?\s*\/>$/gm, (_, section) => directoryListing(e.id, section)),
    // link cards become a link with their description; card grids, tabs and tab items lose their wrappers
    replaceWith(/^<LinkCard\s+title="([^"]+)"\s+href="([^"]+)"(?:\s+description="([^"]*)")?\s*\/>$/gm, (_, title, href, d) =>
      `- [${title}](${href})${d !== undefined && d !== '' ? `: ${d}` : ''}`),
    String.replace(/^<TabItem\s+label="([^"]+)"[^>]*>$/gm, '**$1**'),
    String.replace(/^<\/?(CardGrid|Tabs|TabItem)[^>]*>$/gm, ''),
    String.replace(/^import .*$/gm, ''),
    String.replace(/^<[A-Z]\w*[^>]*\/>$/gm, ''),
    String.replace(/<Badge(?:\s+type="\w+")?\s*>([\s\S]*?)<\/Badge>/g, '**$1**'),
    String.replace(/<!--[\s\S]*?-->/g, ''),
    // empty anchors that keep old #links working carry no content; only the anchor goes, so `## <a id="x"></a>Title`
    // keeps the space after the hashes, and a line that loses one loses its now doubled or trailing spaces too
    replaceWith(/^.*<a id="[^"]*"><\/a>.*$/gm, (line) => pipe(line, String.replace(/<a id="[^"]*"><\/a>/g, ''), String.replace(/(\S) {2,}/g, '$1 '), String.trimEnd)),
    // asides (:::note[Title] ... :::) become quotes; code-group / details wrappers disappear
    replaceWith(/^:{3,4}(note|tip|caution|danger|important|warning)(?:\[([^\]]*)\])?\n([\s\S]*?)^:{3,4}$/gm, (_, kind, title, inner) => aside(kind ?? '', title, inner ?? '')),
    // details keep their title as a bold line; code-group wrappers disappear
    String.replace(/^:{3,4}details\[([^\]]+)\]$/gm, '**$1**'),
    // agent prompts keep their title; the prompt itself stays a fenced block
    replaceWith(/^:{3,4}agent-prompt(?:\[([^\]]*)\])?$/gm, (_, title) => `**${title === undefined || title === '' ? 'Give this to your coding agent' : title}**\n`),
    String.replace(/^:{3,4}(code-group|details)(\[[^\]]*\])?$/gm, ''),
    // layout-only wrappers (the quick start's numbered steps) carry no content
    String.replace(/<div class="mk-qs-steps">\n\n([\s\S]*?)\n\n<\/div>/g, '$1'),
    // the decision tree on Forwarding and topologies is a plain nested list inside its wrapper
    String.replace(/<div class="mk-tree[^"]*">\n\n([\s\S]*?)\n\n<\/div>/g, '$1'),
    String.replace(/^:{3,4}$/gm, ''),
    // site-relative links become absolute, so a page still works when read on its own
    String.replace(/\]\(\//g, `](${site}/`),
    String.replace(/\n{3,}/g, '\n\n'),
  )
  const desc = e.data.description !== undefined && e.data.description !== '' ? `\n> ${e.data.description}\n` : ''
  return `# ${e.data.title}\n${desc}\n${String.trim(body)}\n`
})
