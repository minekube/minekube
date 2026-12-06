// The Minekube docs sidebars, laid out like the Cloudflare developer docs: Connect (identity, networks, relays and
// reachability) and Games (the SDKs, bundles, the dev loop, testing and deploying) are sibling areas, as Cloudflare
// Tunnel sits beside Workers. Games has one group per section folder, each opening on its own index page, in the order a
// developer needs them; Connect gets one group for its networks in the Minekube plugin. astro.config.ts passes them to
// Starlight, and the DirectoryListing component lists a section's pages from them, so sidebars and listings never drift.
// A page that is designed but not built carries a Planned badge here and a status note on the page.
// Each area has a Concepts group, in the Cloudflare sense: one term per page, what it is and why, no steps.

import {Array, Option, String} from 'effect'

const planned = {text: 'Planned', variant: 'caution'}
const preview = {text: 'Preview', variant: 'note'}

// Connect's networks in the Minekube plugin: the next generation of Connect, in preview. One clearly labelled group in
// the Connect sidebar (astro.config.ts), beside the pages of today's Connect plugin, which stay as they are.
export const connectNetworks = {
  label: 'Networks in the Minekube plugin',
  items: [
    {label: 'Overview', link: '/guide/networks/', badge: preview},
    {label: 'Get started', link: '/guide/networks/get-started', badge: preview},
    {
      label: 'Concepts',
      items: [
        {label: 'Overview', link: '/guide/networks/concepts/', badge: preview},
        {label: 'Network', link: '/guide/networks/concepts/network', badge: preview},
        {label: 'Instance and identity', link: '/guide/networks/concepts/instance', badge: preview},
        {label: 'Entry and routing', link: '/guide/networks/concepts/entry-and-routing', badge: preview},
        {label: 'Labels and selectors', link: '/guide/networks/labels', badge: preview},
        {label: 'Joining with consent', link: '/guide/networks/concepts/joining', badge: preview},
        {label: 'Account', link: '/guide/networks/concepts/account', badge: preview},
        {label: 'Connector', link: '/guide/networks/concepts/connector', badge: preview},
        {label: 'Relay', link: '/guide/networks/concepts/relay', badge: preview},
        {label: 'Minekube API', link: '/guide/networks/concepts/api', badge: preview},
        {label: 'Connector, relay and API', link: '/guide/networks/connectivity', badge: preview},
        {label: 'Network model', link: '/guide/networks/network-model', badge: preview},
      ],
    },
    {label: 'Create a network', link: '/guide/networks/create-a-network', badge: preview},
    {label: 'Let servers in', link: '/guide/networks/let-servers-in', badge: preview},
    {label: 'Authenticate servers to your backend', link: '/guide/networks/instance-tokens', badge: preview},
    {label: 'Self-host the Minekube API and relay', link: '/guide/networks/self-host', badge: preview},
    {label: 'connector.json', link: '/guide/networks/connector-json', badge: preview},
  ],
}

// Minekube Cloud: Minecraft servers run on the Akua platform, on your machines or ours, for Connect networks and Games
// bundles alike. Its name lives here, for the sidebar topic and the header.
export const cloud = {label: 'Minekube Cloud', name: 'Cloud', text: 'Your servers, on your machines or ours'}

export const cloudSidebar = [
  {label: 'Overview', link: '/cloud/'},
  {label: 'Servers and clusters', link: '/cloud/concepts'},
  {label: 'Paper quick start', link: '/cloud/paper-quickstart'},
  {label: 'Host on a cluster', link: '/cloud/network'},
  {label: 'Run on your own Kubernetes', link: '/cloud/kubernetes'},
  {label: 'Package your game', link: '/cloud/packaging'},
  {label: 'Share your game', link: '/cloud/share'},
  {label: 'Get players', link: '/cloud/get-players'},
]

export const gamesSidebar = [
  {label: 'Overview', link: '/games/overview'},
  {label: 'Why Minekube Games', link: '/games/why'},
  {
    label: 'Get started',
    items: [
      {label: 'Overview', link: '/games/get-started/'},
      {label: 'Quick start', link: '/games/quick-start'},
      {label: 'Build your first game', link: '/games/get-started/first-game'},
      {label: 'Build with a coding agent', link: '/games/get-started/coding-agent'},
    ],
  },
  {
    label: 'Concepts',
    items: [
      {label: 'Overview', link: '/games/concepts/'},
      {label: 'Bundle', link: '/games/concepts/bundle'},
      {label: 'Game', link: '/games/concepts/game'},
      {label: 'Runtime and live swap', link: '/games/concepts/runtime'},
      {label: 'Recording and replay', link: '/games/concepts/recording'},
      {label: 'Versions and deployments', link: '/games/concepts/versions-and-deployments'},
      {label: 'Platform version', link: '/games/concepts/platform-version'},
    ],
  },
  {
    label: 'Write games',
    items: [
      {label: 'Overview', link: '/games/write/'},
      {label: 'Game structure', link: '/games/write/game-structure'},
      {label: 'Games as Effect components', link: '/games/write/effect-model'},
      {label: 'Paper from TypeScript', link: '/games/write/paper-api'},
      {label: 'Proxy bundles', link: '/games/write/proxy-bundles'},
    ],
  },
  {
    label: 'Local development',
    items: [
      {label: 'Overview', link: '/games/local-development/'},
      {label: 'Develop on the dev server', link: '/games/local-development/dev-server'},
      {label: 'Live swap', link: '/games/local-development/live-swap'},
      {label: 'Run the dev network', link: '/games/local-development/dev-network'},
      {label: 'Live view', link: '/games/local-development/live-view', badge: preview},
      {label: 'Watch and share a world', link: '/games/local-development/watch-and-share', badge: preview},
    ],
  },
  {
    label: 'Testing',
    items: [
      {label: 'Overview', link: '/games/testing/'},
      {label: 'Test rules with Stories', link: '/games/testing/rules'},
      {label: 'Recordings and replay', link: '/games/testing/recordings'},
      {label: 'Test with bot clients', link: '/games/testing/bots'},
      {label: 'The agent loop', link: '/games/testing/agent-loop'},
      {label: 'Devtools and message logs', link: '/games/testing/devtools'},
    ],
  },
  {
    label: 'Versions and deployments',
    items: [
      {label: 'Overview', link: '/games/versions-and-deployments/'},
      {label: 'Vite plugin and configuration', link: '/games/versions-and-deployments/vite-plugin', badge: preview},
      {label: 'Deploy a version', link: '/games/versions-and-deployments/deploy', badge: preview},
      {label: 'Change the platform version', link: '/games/versions-and-deployments/platform-version', badge: preview},
      {label: 'Roll back and undeploy', link: '/games/versions-and-deployments/rollback', badge: preview},
      {label: 'How servers get their bundles', link: '/games/versions-and-deployments/bundle-delivery'},
      {label: 'Controlled updates', link: '/games/versions-and-deployments/controlled-updates', badge: planned},
      {label: 'Hostnames and custom domains', link: '/games/versions-and-deployments/hostnames', badge: planned},
      {label: 'Platform updates', link: '/games/versions-and-deployments/platform-updates', badge: planned},
    ],
  },
  {
    label: 'Platform',
    items: [
      {label: 'Overview', link: '/games/platform/'},
      {label: 'Architecture', link: '/games/platform/architecture'},
      {label: 'The real API', link: '/games/platform/real-api'},
      {label: 'Supported platforms', link: '/games/platform/supported-platforms'},
      {label: 'Performance', link: '/games/platform/performance'},
      {label: 'Limits', link: '/games/platform/limits'},
      {label: 'Open source', link: '/games/platform/open-source'},
      {label: 'Decisions', link: '/games/platform/decisions'},
    ],
  },
  {
    label: 'Reference',
    items: [
      {label: 'Overview', link: '/games/reference/'},
      {label: 'CLI', link: '/games/reference/cli'},
      {label: 'Runtime messages', link: '/games/reference/runtime-messages'},
      {label: 'SDK packages', link: '/games/reference/sdk'},
    ],
  },
  {
    label: 'Examples',
    items: [
      {label: 'Overview', link: '/games/examples/'},
      {label: 'Launcher', link: '/games/examples/launcher'},
      {label: 'Browser wall', link: '/games/examples/browser-wall'},
      {label: 'Lobby', link: '/games/examples/lobby'},
      {label: 'Friends', link: '/games/examples/friends'},
    ],
  },
  {label: 'Glossary', link: '/games/glossary'},
]

export interface SidebarItem {
  readonly label: string
  readonly link?: string
  readonly badge?: {readonly text: string}
  readonly items?: ReadonlyArray<SidebarItem>
}

/** A page's link as a page id: no leading or trailing slash. */
export const pageId = (link: string) => String.replace(/^\/|\/$/g, '')(link)

/** Every group of the Connect, Games and Cloud sidebars that has pages, nested groups after their parent. */
const groups = (items: ReadonlyArray<SidebarItem>): ReadonlyArray<SidebarItem> =>
  Array.flatMap(items, (item) => (item.items === undefined ? [] : [item, ...groups(item.items)]))
const sidebarGroups = groups([connectNetworks, ...gamesSidebar, {label: cloud.label, items: cloudSidebar}])

/** A group's own page: its Overview, where a listing of the group stands. */
const overview = (group: SidebarItem) => Array.findFirst(group.items ?? [], (item) => item.label === 'Overview' && item.link !== undefined)

/**
 * What a DirectoryListing lists, like Cloudflare's: the pages of the section whose Overview is `of` (by default the page
 * it stands on), in sidebar order. A nested group is one entry, linking to its Overview. When `of` is a page of its
 * own, the listing is that page. `None` when no Connect, Games or Cloud sidebar has the page.
 */
export const directoryListing = (of: string): Option.Option<ReadonlyArray<SidebarItem>> => {
  const id = pageId(of)
  const group = Array.findFirst(sidebarGroups, (g) => Array.some(g.items ?? [], (item) => item.link !== undefined && pageId(item.link) === id))
  return Option.map(group, (g) => {
    const items = g.items ?? []
    const own = Array.filter(items, (item) => item.link !== undefined && pageId(item.link) === id)
    if (Array.some(own, (item) => item.label !== 'Overview')) return own
    return Array.flatMap(items, (item) => {
      if (item.items !== undefined) return Option.match(overview(item), {onNone: () => [], onSome: (o): ReadonlyArray<SidebarItem> => [{...o, label: item.label}]})
      return item.link === undefined || pageId(item.link) === id || item.label === 'Overview' ? [] : [item]
    })
  })
}

// Pages that moved when the docs took the Cloudflare layout, for the site's redirect map (real 301s), so every old
// URL keeps working. Each points at the page's final address, with no chains. The Worker's older entries for
// /games/{network,kubernetes,packaging,share,get-players,paper-quickstart} should now point at /cloud/<page>.
export const docsRedirects: Readonly<Record<string, string>> = {
  '/games/game-structure': '/games/write/game-structure',
  '/games/paper-api': '/games/write/paper-api',
  '/games/network-bundles': '/games/write/proxy-bundles',
  '/games/write/network-bundles': '/games/write/proxy-bundles',
  '/games/examples/lobby-network': '/games/examples/lobby',
  '/games/devtools': '/games/testing/devtools',
  '/games/labels': '/guide/networks/labels',
  '/games/deploy': '/games/versions-and-deployments/',
  '/games/versions-and-deployments/publish': '/games/versions-and-deployments/deploy',
  '/games/cli': '/games/reference/cli',
  '/games/platforms': '/games/platform/supported-platforms',
  '/games/how-it-works': '/games/platform/',
  '/games/how-it-works/architecture': '/games/platform/architecture',
  '/games/how-it-works/real-api': '/games/platform/real-api',
  '/games/how-it-works/typescript-and-effect': '/games/write/effect-model',
  '/games/how-it-works/live-swap': '/games/local-development/live-swap',
  '/games/how-it-works/networks': '/guide/networks/network-model',
  '/games/how-it-works/connectivity': '/guide/networks/connectivity',
  '/games/how-it-works/decisions': '/games/platform/decisions',
  '/games/hosting': '/cloud/',
  '/games/hosting/network': '/cloud/network',
  '/games/hosting/kubernetes': '/cloud/kubernetes',
  '/games/hosting/packaging': '/cloud/packaging',
  '/games/hosting/share': '/cloud/share',
  '/games/hosting/get-players': '/cloud/get-players',
  '/games/hosting/paper-quickstart': '/cloud/paper-quickstart',
  '/guide/networks/concepts/registry': '/guide/networks/concepts/api',
}
