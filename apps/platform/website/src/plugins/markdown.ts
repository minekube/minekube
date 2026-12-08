// Markdown features carried over from the VitePress site.
import type {RemarkPlugin} from '@astrojs/markdown-remark'
import {BunServices} from '@effect/platform-bun'
import {Array, Effect, FileSystem, Option, Path, pipe, Schema, String} from 'effect'
import {icon} from '../icons'
import {replaceWith} from '../text'

/** The parts of an mdast node these plugins read and write. */
export interface MdNode {
  type: string
  value?: string | undefined
  url?: string | undefined
  name?: string | undefined
  lang?: string | null | undefined
  meta?: string | null | undefined
  children?: MdNode[] | undefined
  data?: {directiveLabel?: boolean | undefined; hName?: string | undefined; hProperties?: Record<string, unknown> | undefined} | undefined
}

/** An `<!--@include: ...-->` that cannot be read. */
export class IncludeError extends Schema.TaggedError<IncludeError, {readonly brand: unique symbol}>()('IncludeError', {message: Schema.String}) {}

const includeRe = /^<!--\s*@include:\s*(.+?)\s*-->$/

/** The file an `<!--@include: file-->` line names, if `line` is one. */
const includeOf = (line: string) => Option.flatMap(String.match(includeRe)(line), (m) => Option.fromUndefinedOr(m[1]))

/** Reads an included markdown file without its frontmatter. Includes may only pull in files from the docs folder. */
export const readInclude = Effect.fn('readInclude')(function* (fromFile: string, rel: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  // the build always runs from the website folder (the Astro project root)
  const docsRoot = path.resolve('src/content/docs')
  const file = path.resolve(path.dirname(fromFile), rel)
  const relative = path.relative(docsRoot, file)
  if (String.startsWith('..')(relative) || path.isAbsolute(relative)) {
    return yield* IncludeError.make({message: `@include outside src/content/docs: ${rel} (from ${fromFile})`})
  }
  const raw = yield* fs.readFileString(file).pipe(Effect.mapError((error) => IncludeError.make({message: `@include ${rel} (from ${fromFile}): ${error.message}`})))
  return {file, src: String.replace(/^---\n[\s\S]*?\n---\n/, '')(String.replaceAll('\r\n', '\n')(raw))}
})

const expandFrom = (src: string, fromFile: string): Effect.Effect<string, IncludeError, FileSystem.FileSystem | Path.Path> =>
  Effect.map(
    Effect.forEach(String.split(src, '\n'), (line) =>
      Option.match(includeOf(line), {
        onNone: () => Effect.succeed(line),
        onSome: (rel) => Effect.flatMap(readInclude(fromFile, rel), (inc) => expandFrom(inc.src, inc.file)),
      }), {concurrency: 1}),
    (lines) => Array.join(lines, '\n'),
  )

/** Text-level include expansion, used by the plain-markdown (.md / llms) routes. */
export const expandIncludes = Effect.fn('expandIncludes')(function* (src: string, fromFile: string) {
  return yield* expandFrom(src, fromFile)
})

/** Ids of the tabs and prompts on one page, so each page numbers its own from 1. */
interface PageIds {group: number; prompt: number}

/**
 * `<!--@include: ./file.md-->` splices another markdown file in place, and
 * `:::code-group` / `:::details[Title]` containers render as tabs / <details>, and
 * `:::agent-prompt[Title]` renders its text fence as a prompt with a Copy button, and
 * `<svg data-icon="name" ...></svg>` gets the drawing of that icon from src/icons.ts.
 */
export const remarkCompat: RemarkPlugin = function () {
  const parse = (src: string): MdNode => this.parse(src)
  return (tree, vfile) => Effect.runPromise(transform(parse, tree, vfile.path).pipe(Effect.provide(BunServices.layer)))
}

const transform = Effect.fn('remarkCompat')(function* (parse: (src: string) => MdNode, tree: MdNode, filePath: string) {
  const ids: PageIds = {group: 0, prompt: 0}
  yield* expand(parse, ids, tree, filePath)
  vitepressHeadingIds(tree)
  arrows(tree)
  const f = String.replaceAll('\\', '/')(filePath)
  pageLinks(Option.getOrUndefined(Option.map(String.indexOf('/src/content/docs/')(f), (i) => posixDirname(String.slice(i + '/src/content/docs'.length)(f)))), tree)
})

const posixDirname = (file: string) =>
  Option.match(String.lastIndexOf('/')(file), {
    onNone: () => '.',
    onSome: (cut) => (cut === 0 ? '/' : String.slice(0, cut)(file)),
  })

/** `a/b` + `../c` -> `a/c`, as path.posix.join does for the relative links below. */
const posixJoin = (dir: string, file: string) => {
  const parts: string[] = []
  for (const part of String.split(`${dir}/${file}`, '/')) {
    if (part === '..') parts.pop()
    else if (part !== '.' && (part !== '' || parts.length === 0)) parts.push(part)
  }
  return Array.join(parts, '/')
}

// Relative links to another doc's file (`gate.md`, `plugin.md#x`) point at its page as an absolute path,
// not at the raw .md download.
function pageLinks(docsDir: string | undefined, node: MdNode) {
  if ((node.type === 'link' || node.type === 'definition') && node.url !== undefined && !/^([a-z][a-z0-9+.-]*:|\/\/|#)/i.test(node.url) && /\.mdx?(#|$)/.test(node.url)) {
    const [file, hash] = String.split(node.url, '#')
    let target = String.startsWith('/')(file) || docsDir === undefined ? file : posixJoin(docsDir, file)
    target = String.replace(/\.mdx?$/, '')(target)
    target = /(^|\/)index$/.test(target) ? String.replace(/index$/, '')(target) : target
    node.url = target + (hash !== undefined && hash !== '' ? '#' + hash : '')
  }
  for (const child of node.children ?? []) pageLinks(docsDir, child)
}

// Prose "->" / "<->" as real arrows and the one VitePress emoji code we use (Inter's ligature isn't in the Fontsource build); code stays literal.
function arrows(node: MdNode) {
  if (node.type === 'text') node.value = String.replaceAll(':point_up_2:', '👆')(String.replace(/(^|[^-<])->/g, '$1→')(String.replaceAll('<->', '↔')(node.value ?? '')))
  else for (const child of node.children ?? []) arrows(child)
}

const expand = (parse: (src: string) => MdNode, ids: PageIds, node: MdNode, fromFile: string): Effect.Effect<void, IncludeError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const children = node.children
    if (children === undefined) return
    for (let i = 0; i < children.length; i++) {
      const child = children[i]
      if (child === undefined) continue
      const include = child.type === 'html' ? includeOf(String.trim(child.value ?? '')) : Option.none()
      if (Option.isSome(include)) {
        const inc = yield* readInclude(fromFile, include.value)
        const sub = parse(inc.src)
        yield* expand(parse, ids, sub, inc.file)
        const spliced = sub.children ?? []
        children.splice(i, 1, ...spliced)
        i += spliced.length - 1
        continue
      }
      if (child.type === 'html') child.value = iconHtml(badgeHtml(child.value ?? ''))
      if (child.type === 'containerDirective' && child.name === 'code-group') codeGroup(ids, child)
      else if (child.type === 'containerDirective' && child.name === 'details') details(child)
      else if (child.type === 'containerDirective' && child.name === 'agent-prompt') agentPrompt(ids, child)
      yield* expand(parse, ids, child, fromFile)
    }
  })

const escapeAttr = (s: string) => String.replaceAll('"', '&quot;')(String.replaceAll('<', '&lt;')(String.replaceAll('&', '&amp;')(s)))

// tabs named after a platform show that platform's logo
const logos: readonly (readonly [RegExp, string])[] = [
  [/bungee/i, '/images/logos/spigot-96.webp'],
  [/velocity/i, '/images/logos/velocity-96.webp'],
  [/paper|spigot|bukkit/i, '/images/logos/paper-96.webp'],
  [/gate/i, '/images/logos/minekube-96.webp'],
]
const logoImg = (label: string) =>
  Option.match(Array.findFirst(logos, ([re]) => re.test(label)), {
    onNone: () => '',
    onSome: ([, logo]) => `<img src="${logo}" alt="" width="16" height="16" />`,
  })

function codeGroup(ids: PageIds, node: MdNode) {
  const id = `cg-${++ids.group}`
  const codes = Array.filter(node.children ?? [], (c) => c.type === 'code')
  const labels = Array.map(codes, (c, i) => {
    const t = String.match(/title="([^"]*)"/)(c.meta ?? '')
    if (Option.isSome(t)) c.meta = String.trim(String.replace(t.value[0], '')(c.meta ?? ''))
    // the tab already names the file, so the block gets no extra terminal or editor frame
    c.meta = String.trim(`${c.meta ?? ''} frame="none"`)
    return Option.match(t, {onSome: (m) => m[1] ?? '', onNone: () => (c.lang !== undefined && c.lang !== null && c.lang !== '' ? c.lang : `Tab ${i + 1}`)})
  })
  node.data = {hName: 'div', hProperties: {className: ['code-group'], 'data-code-group': id}}
  node.children = [
    {
      type: 'html',
      value: `<div class="code-group-tabs" role="tablist">${Array.join(Array.map(labels, (l, i) =>
        `<button type="button" role="tab" id="${id}-tab-${i}" aria-controls="${id}-panel-${i}" aria-selected="${i === 0}" tabindex="${i === 0 ? 0 : -1}" data-tab="${i}">${logoImg(l)}${escapeAttr(l)}</button>`), '')}</div>`,
    },
    ...Array.map(codes, (c, i) => ({
      type: 'codeGroupPanel',
      data: {hName: 'div', hProperties: {className: ['code-group-panel'], role: 'tabpanel', id: `${id}-panel-${i}`, 'aria-labelledby': `${id}-tab-${i}`, hidden: i !== 0, 'data-panel': i}},
      children: [c],
    })),
  ]
}

/** The `[Title]` of a container directive, taken off its children. */
const takeLabel = (node: MdNode) => {
  const [first] = node.children ?? []
  return first?.data?.directiveLabel === true ? node.children?.shift() : undefined
}

function details(node: MdNode) {
  const label = takeLabel(node)
  node.data = {hName: 'details', hProperties: {className: ['details-block']}}
  node.children = [
    {type: 'detailsSummary', data: {hName: 'summary'}, children: label?.children ?? [{type: 'text', value: 'Details'}]},
    ...(node.children ?? []),
  ]
}

/** `<svg data-icon="users" ...></svg>` (or `<svg data-icon="users" ... />`) raw HTML -> the same svg with the icon's
 * drawing inside. scripts/check-llms.ts fails the build output if any data-icon survives (in .mdx, for example). */
export function iconHtml(html: string) {
  return replaceWith(/<svg([^>]*?) data-icon="([\w-]+)"([^>]*?)\s*(?:\/>|><\/svg>)/g, (_, before, name, after) => `<svg${before}${after}>${icon(name ?? '')}</svg>`)(html)
}

/** `<Badge type="tip">Text</Badge>` raw HTML (open and close tags arrive as separate nodes) -> styled span. */
export function badgeHtml(html: string) {
  return pipe(
    html,
    replaceWith(/<Badge(?:\s+type="(\w+)")?\s*>/g, (_, t) => `<span class="mk-badge mk-badge-${t ?? 'tip'}">`),
    String.replace(/<\/Badge>/g, '</span>'),
  )
}

// VitePress heading slugs (@mdit-vue/shared slugify), so every existing
// /page#anchor link keeps working. Astro keeps ids that are already set.
const rSpecial = /[\s~`!@#$%^&*()\-_+=[\]{}|\\;:"'“”‘’<>,.?/]+/g
export const vitepressSlug = (s: string) => {
  // oxlint-disable-next-line eslint/no-control-regex -- VitePress's slugify drops control characters, so the ids match it
  const stripped = String.replace(/[\u0000-\u001f]/g, '')(String.replace(/[̀-ͯ]/g, '')(String.normalize('NFKD')(s)))
  const dashed = String.replace(/^-+|-+$/g, '')(String.replace(/-{2,}/g, '-')(String.replace(rSpecial, '-')(stripped)))
  return String.toLowerCase(String.replace(/^(\d)/, '_$1')(dashed))
}

// VitePress slugged text and inline code, never inline HTML (badges).
const headingText = (n: MdNode): string =>
  n.type === 'text' || n.type === 'inlineCode' ? (n.value ?? '') : n.type === 'html' ? '' : Array.join(Array.map(n.children ?? [], headingText), '')

/** Sets heading ids in mdast, ahead of the rehype slugger Starlight runs. */
function vitepressHeadingIds(tree: MdNode) {
  const seen = new Map<string, number>()
  const visit = (n: MdNode) => {
    if (n.type === 'heading') {
      const base = vitepressSlug(String.trim(headingText(n)))
      const count = seen.get(base) ?? 0
      seen.set(base, count + 1)
      n.data = {...n.data, hProperties: {...n.data?.hProperties, id: count > 0 ? `${base}-${count}` : base}}
    }
    for (const child of n.children ?? []) visit(child)
  }
  visit(tree)
}

// A prompt to paste into a coding agent, after the Akua dashboard prompt: a window titled with what the prompt
// does, the prompt text collapsed to a few lines with a fade, a "Show all"/"Less" toggle and a "Copy prompt" button,
// then the optional note under the window. The script in astro.config.ts listens on the document, so it needs no
// per-page setup and keeps working across page navigations.
const chevronSvg = '<svg class="ap-chev" viewBox="0 0 24 24" width="15" height="15" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>'
const copySvg = `<svg class="ap-ico ap-ico-copy" viewBox="0 0 24 24" width="15" height="15" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">${icon('copy')}</svg>`
const doneSvg = '<svg class="ap-ico ap-ico-done" viewBox="0 0 16 16" width="15" height="15" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="6.75" pathLength="1"/><path d="m5.25 8.25 1.9 1.9 3.6-3.9" pathLength="1"/></svg>'

const nodeText = (n: MdNode): string => (n.value ?? '') + Array.join(Array.map(n.children ?? [], nodeText), '')
const escapeHtml = (s: string) => String.replaceAll('>', '&gt;')(escapeAttr(s))

function agentPrompt(ids: PageIds, node: MdNode) {
  const id = `ap-${++ids.prompt}`
  const label = takeLabel(node)
  const code = Array.findFirst(node.children ?? [], (c) => c.type === 'code')
  if (Option.isNone(code)) throw new Error(':::agent-prompt needs a fenced block with the prompt text')
  const note = Array.filter(node.children ?? [], (c) => c !== code.value)
  node.data = {hName: 'figure', hProperties: {className: ['agent-prompt', 'not-content'], 'aria-labelledby': `${id}-title`}}
  node.children = [
    {
      type: 'html',
      value:
        `<div class="ap-window"><div class="ap-bar"><span class="ap-lights" aria-hidden="true"><i></i><i></i><i></i></span>` +
        `<span class="ap-title" id="${id}-title">${escapeHtml(label === undefined ? 'Give this to your coding agent' : nodeText(label))}</span></div>` +
        `<div class="ap-body"><pre class="ap-text" id="${id}-text" tabindex="0" aria-label="Prompt text"><code>${escapeHtml(code.value.value ?? '')}</code></pre>` +
        `<div class="ap-tools"><button type="button" class="ap-more" data-agent-prompt-more aria-expanded="false" aria-controls="${id}-text">` +
        `<span class="ap-show">Show all</span><span class="ap-less">Less</span>${chevronSvg}</button>` +
        `<button type="button" class="ap-copy" data-agent-prompt-copy aria-describedby="${id}-title">` +
        `${copySvg}${doneSvg}<span class="ap-label">Copy prompt</span><span class="ap-done">Copied</span></button></div></div></div>`,
    },
    ...(note.length > 0 ? [{type: 'agentPromptNote', data: {hName: 'div', hProperties: {className: ['ap-note']}}, children: note}] : []),
    {type: 'html', value: '<span class="ap-status sr-only" role="status" aria-live="polite"></span>'},
  ]
}
