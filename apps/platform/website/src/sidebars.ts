// The Minekube docs sidebars, one per product, laid out like the Cloudflare developer docs: a product is the first
// segment of its URLs and has a sidebar of its own (src/directory.ts lists the products and their groups). A larger
// product has one group per section folder, each opening on its own index page, in the order a reader needs them.
// astro.config.ts makes each sidebar a topic, and the DirectoryListing component lists a section's pages from them, so
// sidebars and listings never drift. A sidebar links only its own product's pages: the topic of a page is the first
// sidebar that has it. A page that is designed but not built carries a Planned badge here and a status note on the page.
// Each product with concepts has them on pages of their own, in the Cloudflare sense: one term per page, what it is and
// why, no steps. The groups come in the order of the Cloudflare docs, where a product has them: overview, get started,
// concepts, design decisions, how-to guides, configuration, platform (limits, plans, changelog), reference,
// troubleshooting and FAQ.

import {Array, Option, Record, String} from 'effect'

const planned = {text: 'Planned', variant: 'caution'}
const preview = {text: 'Preview', variant: 'note'}
const external = {target: '_blank', rel: 'noopener noreferrer'}

// Connect: today's Connect plugin and Gate, in production. Its next generation, in the Minekube plugin, is the
// Networks and Relays products. Its landing is /connect/; its docs start at /connect/overview.
const connect = [
  // get started, then set up a Connector, then concepts, task guides, reference, and background. New pages go in
  // the group that matches what the reader does.
  {
    label: 'Get started',
    items: [
      {label: 'Overview', link: '/connect/overview'},
      {label: 'Quick start', link: '/connect/quick-start'},
      {label: 'Downloads', link: '/connect/downloads'},
      {label: 'Join your server', link: '/connect/joining'},
    ],
  },
  {
    label: 'Connectors',
    items: [
      {label: 'Overview', link: '/connect/connectors/'},
      {label: 'Gate connector', link: '/connect/connectors/gate'},
      {label: 'Java plugin connector', link: '/connect/connectors/plugin'},
    ],
  },
  {
    label: 'Concepts',
    items: [
      {label: 'How tunnels work', link: '/connect/tunnels'},
      {label: 'Edge locations', link: '/connect/locations'},
      {label: 'DDoS and bot protection', link: '/connect/protections'},
    ],
  },
  // Design decisions: a group of Connect's own goes here, after Concepts, as in every product below.
  {
    label: 'How-to guides',
    items: [
      {label: 'Host from your own PC', link: '/connect/localhost'},
      {label: 'Use a custom domain', link: '/connect/domains'},
      {label: 'Bedrock players', link: '/connect/bedrock'},
      {label: 'Forwarding and topologies', link: '/connect/topologies'},
      {label: 'Login and auth plugins', link: '/connect/login-plugins'},
      {label: 'Offline mode', link: '/connect/offline-mode'},
      {label: 'Advertise your server', link: '/connect/advertising'},
    ],
  },
  {
    label: 'Reference',
    items: [
      {label: 'Compatibility matrix', link: '/connect/compatibility'},
      {label: 'Login plugin integration', link: '/connect/login-plugin-integration'},
      {label: 'AuthSession API', link: '/connect/auth-api', badge: planned},
    ],
  },
  {
    label: 'Platform',
    items: [
      {label: 'Plans', link: '/plans'},
      {label: 'Changelog', link: '/changelog/'},
      {label: 'Roadmap', link: '/connect/roadmap'},
    ],
  },
  {
    label: 'About Connect',
    collapsed: true,
    items: [
      {label: 'Why Connect', link: '/connect/why'},
      {label: 'Use cases', link: '/connect/use-cases'},
      {label: 'Adoption plan', link: '/connect/adoption-plan'},
    ],
  },
  {
    label: 'Resources',
    items: [
      {label: 'Connect dashboard', link: 'https://app.minekube.com', attrs: external},
      {label: 'Classic Connect site', link: 'https://connect.minekube.com', attrs: external},
      {label: 'Gate Proxy', link: 'https://gate.minekube.com', attrs: external},
      {label: 'Blog', link: '/blog/'},
      {label: 'Team', link: '/team'},
    ],
  },
]

// Networks in the Minekube plugin: the next generation of Connect. The product is in preview as a whole (its entry
// in src/content/directory and a note on each page), so its pages carry no badge of their own.
const networks = [
  {label: 'Overview', link: '/networks/'},
  {label: 'Get started', link: '/networks/get-started'},
  {
    label: 'Concepts',
    items: [
      {label: 'Overview', link: '/networks/concepts/'},
      {label: 'Network', link: '/networks/concepts/network'},
      {label: 'Entry and routing', link: '/networks/concepts/entry-and-routing'},
      {label: 'Labels and selectors', link: '/networks/labels'},
      {label: 'Joining with consent', link: '/networks/concepts/joining'},
      {label: 'Connector', link: '/networks/concepts/connector'},
      {label: 'Network model', link: '/networks/network-model'},
    ],
  },
  {
    label: 'Design decisions',
    items: [
      {label: 'Networks and the relay', link: '/networks/design/relay'},
    ],
  },
  {
    label: 'How-to guides',
    items: [
      {label: 'Create a network', link: '/networks/create-a-network'},
      {label: 'Let servers in', link: '/networks/let-servers-in'},
    ],
  },
  {label: 'Configuration', items: [{label: 'connector.json', link: '/networks/connector-json'}]},
  {
    label: 'Platform',
    items: [
      {label: 'Limits', link: '/networks/limits'},
      {label: 'Changelog', link: '/changelog/'},
    ],
  },
  {label: 'Troubleshooting', link: '/networks/troubleshooting'},
]

const relays = [
  {label: 'Overview', link: '/relays/'},
  {label: 'Connector, relay and API', link: '/relays/connectivity'},
  // Design decisions: the Relays group goes here.
  {label: 'Self-host the Minekube API and relay', link: '/relays/self-host'},
  {label: 'Configuration', link: '/relays/configuration'},
  {label: 'Limits', link: '/relays/limits'},
]

const identity = [
  {label: 'Overview', link: '/identity/'},
  {label: 'Instances and identity', link: '/identity/instances'},
  {
    label: 'Design decisions',
    items: [
      {label: 'Keys and joining', link: '/identity/design/keys-and-joining'},
    ],
  },
  {label: 'Authenticate servers to your backend', link: '/identity/instance-tokens'},
]

const accounts = [{label: 'Minekube accounts', link: '/accounts/'}]

const games = [
  {label: 'Overview', link: '/games/overview'},
  {label: 'Why Minekube Games', link: '/games/why'},
  {
    label: 'Get started',
    items: [
      {label: 'Overview', link: '/games/get-started/'},
      {label: 'Quick start', link: '/games/quick-start'},
      {label: 'Build your first game', link: '/games/get-started/first-game'},
      {label: 'Deploy your game', link: '/games/deploy'},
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
      {label: 'Platform version', link: '/games/concepts/platform-version'},
    ],
  },
  {
    label: 'Design decisions',
    items: [
      {label: 'Runtimes', link: '/games/design/runtimes'},
    ],
  },
  {
    label: 'Write games',
    items: [
      {label: 'Overview', link: '/games/write/'},
      {label: 'Game structure', link: '/games/write/game-structure'},
      {label: 'Games as Effect components', link: '/games/write/effect-model'},
      {label: 'Paper from TypeScript', link: '/games/write/paper-api'},
      {label: 'Games on Minestom', link: '/games/write/minestom', badge: preview},
      {label: 'Proxy bundles', link: '/games/write/proxy-bundles'},
      {label: 'Start servers from code', link: '/games/write/instances', badge: preview},
      {label: 'Sleep when empty', link: '/games/write/sleep', badge: preview},
    ],
  },
  {
    label: 'Local development',
    items: [
      {label: 'Overview', link: '/games/local-development/'},
      {label: 'Develop on the dev server', link: '/games/local-development/dev-server'},
      {label: 'Live swap', link: '/games/local-development/live-swap'},
      {label: 'Profile a game', link: '/games/local-development/profile'},
      {label: 'Run the dev network', link: '/games/local-development/dev-network'},
    ],
  },
  {
    label: 'Testing',
    items: [
      {label: 'Overview', link: '/games/testing/'},
      {label: 'Test rules with Stories', link: '/games/testing/rules'},
      {label: 'Recordings and replay', link: '/games/testing/recordings'},
      {label: 'The agent loop', link: '/games/testing/agent-loop'},
      {label: 'Devtools and message logs', link: '/games/testing/devtools'},
    ],
  },
  {
    label: 'Configuration',
    items: [
      {label: 'Overview', link: '/games/configuration/'},
      {label: 'Vite plugin and configuration', link: '/games/configuration/vite-plugin'},
      {label: 'Change the platform version', link: '/games/configuration/platform-version'},
    ],
  },
  {
    label: 'Platform',
    items: [
      {label: 'Overview', link: '/games/platform/'},
      {label: 'Limits', link: '/games/platform/limits'},
      {label: 'Supported platforms', link: '/games/platform/supported-platforms'},
      {label: 'Architecture', link: '/games/platform/architecture'},
      {label: 'The real API', link: '/games/platform/real-api'},
      {label: 'Changelog', link: '/changelog/'},
    ],
  },
  {
    label: 'Reference',
    items: [
      {label: 'Overview', link: '/games/reference/'},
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
  {label: 'Troubleshooting', link: '/games/troubleshooting'},
  {label: 'FAQ', link: '/games/faq'},
]

// Deployments serves every kind of bundle, games and proxy bundles alike, so it is a product of its own.
const deployments = [
  {label: 'Overview', link: '/deployments/'},
  {
    label: 'Concepts',
    items: [
      {label: 'Versions and deployments', link: '/deployments/concepts'},
      {label: 'How servers get their bundles', link: '/deployments/bundle-delivery'},
      {label: 'Hostnames and custom domains', link: '/deployments/hostnames'},
      {label: 'Controlled updates', link: '/deployments/controlled-updates', badge: planned},
    ],
  },
  // Design decisions: the Deployments group goes here.
  {
    label: 'How-to guides',
    items: [
      {label: 'Deploy a version', link: '/deployments/deploy'},
      {label: 'Run different games on different servers', link: '/deployments/different-servers'},
      {label: 'Roll back and undeploy', link: '/deployments/rollback'},
    ],
  },
  {
    label: 'Platform',
    items: [
      {label: 'Limits', link: '/deployments/limits'},
      {label: 'Changelog', link: '/changelog/'},
    ],
  },
]

const clients = [
  {label: 'Overview', link: '/clients/'},
  {label: 'Test with bot clients', link: '/clients/bots'},
  {label: 'Play as your own account', link: '/clients/your-account'},
  {label: 'Live view', link: '/clients/live-view', badge: preview},
  {label: 'Watch and share a world', link: '/clients/watch-and-share', badge: preview},
]

// Minekube Cloud: where servers run. Managed instances run on a host a network was granted (Cloud Games, the process
// host, a host of your own); Minecraft servers also run on the Akua platform, on your machines or ours. One product for
// now; its sections are at /cloud/servers/, /cloud/clusters/, /cloud/packages/ and /cloud/hosts/, so each can become a
// product of its own without moving.
const cloud = [
  {label: 'Overview', link: '/cloud/'},
  {label: 'Servers and clusters', link: '/cloud/concepts'},
  {
    label: 'Hosts',
    items: [
      {label: 'Overview', link: '/cloud/hosts/'},
      {label: "Minekube's host", link: '/cloud/hosts/cloud-games', badge: preview},
      {label: 'Write a host', link: '/cloud/hosts/write-a-host'},
    ],
  },
  {
    label: 'Design decisions',
    items: [
      {label: 'Managed instances', link: '/cloud/design/instances'},
      {label: 'Sleep and wake', link: '/cloud/design/sleep-and-wake'},
      {label: 'Hosts', link: '/cloud/design/hosts'},
      {label: 'Cloud Games isolation', link: '/cloud/design/isolation'},
    ],
  },
  {
    label: 'Servers',
    items: [
      {label: 'Overview', link: '/cloud/servers/'},
      {label: 'Paper quick start', link: '/cloud/servers/paper-quickstart'},
      {label: 'Get players', link: '/cloud/servers/get-players'},
    ],
  },
  {
    label: 'Clusters',
    items: [
      {label: 'Overview', link: '/cloud/clusters/'},
      {label: 'Host on a cluster', link: '/cloud/clusters/network'},
      {label: 'Run on your own Kubernetes', link: '/cloud/clusters/kubernetes'},
    ],
  },
  {
    label: 'Packages',
    items: [
      {label: 'Overview', link: '/cloud/packages/'},
      {label: 'Package your game', link: '/cloud/packages/packaging'},
      {label: 'Share your game', link: '/cloud/packages/share'},
    ],
  },
  {
    label: 'Platform',
    items: [
      {label: 'Limits', link: '/cloud/limits'},
      {label: 'Plans', link: '/plans'},
      {label: 'Changelog', link: '/changelog/'},
    ],
  },
  {label: 'Troubleshooting', link: '/cloud/troubleshooting'},
]

const fundamentals = [
  {label: 'Overview', link: '/fundamentals/'},
  {
    label: "Who it's for",
    items: [
      {label: 'Overview', link: '/fundamentals/paths/'},
      {label: 'Players', link: '/fundamentals/paths/players'},
      {label: 'Game developers', link: '/fundamentals/paths/game-developers'},
      {label: 'Server and network owners', link: '/fundamentals/paths/server-owners'},
      {label: 'Hosting companies', link: '/fundamentals/paths/hosting'},
      {label: 'Plugin and SDK authors', link: '/fundamentals/paths/sdk-authors'},
      {label: 'Self-hosters and forkers', link: '/fundamentals/paths/self-hosting'},
      {label: 'AI agents and tools', link: '/fundamentals/paths/agents'},
    ],
  },
  {label: 'Concepts', link: '/fundamentals/concepts'},
  {
    label: 'Why it works this way',
    items: [
      {label: 'Overview', link: '/fundamentals/design/'},
      {label: 'Local works like remote', link: '/fundamentals/design/local-and-remote'},
      {label: 'Domains and self-hosting', link: '/fundamentals/design/domains-and-self-hosting'},
      {label: 'Stories a stack must serve', link: '/fundamentals/design/stacks', badge: planned},
    ],
  },
  {label: 'Glossary', link: '/fundamentals/glossary'},
  {label: 'Limits', link: '/fundamentals/limits'},
  {label: 'Performance', link: '/fundamentals/performance'},
  {label: 'Open source', link: '/fundamentals/open-source'},
  {label: 'Platform updates', link: '/fundamentals/platform-updates', badge: planned},
]

// The Minekube API is a reference, not a product of its own capability. Its reference generated from the HttpApi
// definitions, by product, is to come.
const api = [
  {label: 'The Minekube API', link: '/api/'},
  {label: 'Limits and errors', link: '/api/limits'},
]

const cli = [{label: 'CLI reference', link: '/cli/'}]

export interface SidebarItem {
  readonly label: string
  readonly link?: string
  readonly badge?: {readonly text: string}
  readonly items?: ReadonlyArray<SidebarItem>
}

/** Each product's sidebar, by its id in the directory (src/directory.ts). */
export const sidebars = {connect, networks, relays, identity, accounts, games, deployments, clients, cloud, fundamentals, api, cli}

/** A page's link as a page id: no leading or trailing slash. */
export const pageId = (link: string) => String.replace(/^\/|\/$/g, '')(link)

/** Every group of every sidebar that has pages, nested groups after their parent; each product's sidebar is one too. */
const groups = (items: ReadonlyArray<SidebarItem>): ReadonlyArray<SidebarItem> =>
  Array.flatMap(items, (item) => (item.items === undefined ? [] : [item, ...groups(item.items)]))
const sidebarGroups = groups(Array.map(Record.toEntries(sidebars), ([label, items]): SidebarItem => ({label, items})))

/** A group's own page: its Overview, where a listing of the group stands. */
const overview = (group: SidebarItem) => Array.findFirst(group.items ?? [], (item) => item.label === 'Overview' && item.link !== undefined)

/**
 * What a DirectoryListing lists, like Cloudflare's: the pages of the section whose Overview is `of` (by default the page
 * it stands on), in sidebar order. A nested group is one entry, linking to its Overview, or its own pages when it has
 * none. When `of` is a page of its own, the listing is that page. `None` when no sidebar has the page.
 */
export const directoryListing = (of: string): Option.Option<ReadonlyArray<SidebarItem>> => {
  const id = pageId(of)
  const group = Array.findFirst(sidebarGroups, (g) => Array.some(g.items ?? [], (item) => item.link !== undefined && pageId(item.link) === id))
  return Option.map(group, (g) => {
    const items = g.items ?? []
    const own = Array.filter(items, (item) => item.link !== undefined && pageId(item.link) === id)
    if (Array.some(own, (item) => item.label !== 'Overview')) return own
    return Array.flatMap(items, (item) => {
      if (item.items !== undefined) {
        return Option.match(overview(item), {
          // a group without an Overview of its own, such as Platform, lists its pages here
          onNone: () => Array.filter(item.items ?? [], (page) => page.link !== undefined && String.startsWith('/')(page.link)),
          onSome: (o): ReadonlyArray<SidebarItem> => [{...o, label: item.label}],
        })
      }
      return item.link === undefined || pageId(item.link) === id || item.label === 'Overview' ? [] : [item]
    })
  })
}
