import type {APIRoute} from 'astro'
import type {CollectionEntry} from 'astro:content'
import {Array, Effect, String} from 'effect'
import {inOrder} from '../directory'
import {llmsPages, mdPath, runRoute, origin} from '../plugins/llms'
import {plans} from '../components/vue/plans/settings'

// llms.txt (https://llmstxt.org): what Minekube's two products are and the facts people ask about most, then every
// page under its product (src/directory.ts), each linking to its Markdown twin.
const line = (e: CollectionEntry<'docs'>) =>
  `- [${e.data.title}](${origin}${mdPath(e.id)})${e.data.description !== undefined && e.data.description !== '' ? `: ${String.replace(/\s+/g, ' ')(e.data.description)}` : ''}`

/** A product's pages: those under the first segment of its URL. */
const under = (url: string) => {
  const segment = String.slice(1, -1)(url)
  return (id: string) => id === segment || String.startsWith(`${segment}/`)(id)
}

const sections: readonly (readonly [string, (id: string) => boolean])[] = [
  ...Array.map(inOrder, (p) => [p.name, under(p.entry.url)] as const),
  ['Changelog', (id) => id === 'changelog' || String.startsWith('changelog/')(id)],
  ['Blog', (id) => String.startsWith('blog/')(id)],
  ['About', () => true],
]

/** Each page under the first section it belongs to, sections without pages left out. */
const sectionsOf = (pages: readonly CollectionEntry<'docs'>[]) => {
  const used = new Set<string>()
  const parts = Array.map(sections, ([name, test]) => {
    const list = Array.filter(pages, (e) => !used.has(e.id) && test(e.id))
    for (const e of list) used.add(e.id)
    return list.length > 0 ? `## ${name}\n\n${Array.join(Array.map(list, line), '\n')}` : ''
  })
  return Array.join(Array.filter(parts, (part) => part !== ''), '\n\n')
}

export const GET: APIRoute = () => runRoute(Effect.map(llmsPages, (pages) => {
  const body = sectionsOf(pages)
  const intro = `# Minekube

> Minekube has two products. Minekube Connect gives any Minecraft server or proxy a public address and DDoS protection without port forwarding. Minekube Games lets you write Minecraft games and networks in TypeScript and Effect against Paper's and Velocity's real API, and swaps them on save while players stay connected.

Minekube Connect: a small Connector (the Connect plugin for Paper, Spigot, Velocity or BungeeCord, or the Gate proxy with Connect switched on) opens an outbound tunnel to the Connect edge network, and Java and Bedrock players join by name, for example \`live-beru.play.minekube.net\`. Key facts:

- Pricing: Free forever (${plans.free.price}): unlimited endpoints and players, the DDoS-protected global edge, unlimited organization members and custom domains. Plus: ${plans.plus.price} per month per organization, adding branding opt-outs (Browser Hub fallback, default tablist, fallback MOTD), a custom fallback MOTD, priority support and automated chat moderation. See ${origin}/plans
- Bedrock: Microsoft/Xbox-authenticated Bedrock players join on the same address (port 19132); the edge translates Bedrock, so servers need no Geyser or Floodgate.
- Get started: ${origin}/connect/quick-start.md
- Dashboard: https://app.minekube.com
- Gate proxy (Connect built in): https://gate.minekube.com

Minekube Games: the Minekube plugin on Paper (and on Velocity for networks) hosts your TypeScript bundle, records every session, and serves devtools with an MCP server for coding agents. Key facts:

- Get started: ${origin}/games/quick-start.md
- Install the CLI with \`curl -fsSL https://minekube.com/install | bash\` (Windows: \`powershell -c "irm https://minekube.com/install.ps1 | iex"\`), create a project with \`mk init my-game\`, start the dev server with \`mk server\` and install the game on every save with \`mk dev .\`
- Requirements: Bun 1.4.4 or newer, Java 25 and Minecraft: Java Edition 26.3
- Overview: ${origin}/games/overview.md, CLI reference: ${origin}/cli.md

Minekube is one platform in three parts: Connect (servers reachable without an open port, and networks in the Minekube plugin, in preview: ${origin}/networks.md), Games, and Minekube Cloud (servers on the Akua platform: ${origin}/cloud.md). How they fit together: ${origin}/fundamentals.md. Every product: ${origin}/products.md

Every docs page as Markdown: append \`.md\` to its URL. All docs in one file: ${origin}/llms-full.txt
`
  return new Response(`${intro}\n${body}\n`, {headers: {'content-type': 'text/plain; charset=utf-8'}})
}))
