// Docs pages that moved, for the site's redirect map (worker/Website.ts answers them with real 301s), so every old URL
// keeps working. Keys are old paths without a trailing slash; the Worker adds the slash, .html, index.html and .md
// forms. Each points at the page's final address, with no chains: an older move is resolved through the newer ones.

import {Array, Option, Record, String} from 'effect'

// The docs split by product (tasks.md, "Docs nach Produkten"): a product is the first segment of its URLs.
const byProduct: Readonly<Record<string, string>> = {
  '/guide/networks': '/networks/',
  '/guide/networks/get-started': '/networks/get-started',
  '/guide/networks/concepts': '/networks/concepts/',
  '/guide/networks/concepts/network': '/networks/concepts/network',
  '/guide/networks/concepts/entry-and-routing': '/networks/concepts/entry-and-routing',
  '/guide/networks/concepts/joining': '/networks/concepts/joining',
  '/guide/networks/concepts/connector': '/networks/concepts/connector',
  '/guide/networks/labels': '/networks/labels',
  '/guide/networks/network-model': '/networks/network-model',
  '/guide/networks/create-a-network': '/networks/create-a-network',
  '/guide/networks/let-servers-in': '/networks/let-servers-in',
  '/guide/networks/connector-json': '/networks/connector-json',
  '/guide/networks/concepts/relay': '/relays/',
  '/guide/networks/connectivity': '/relays/connectivity',
  '/guide/networks/self-host': '/relays/self-host',
  '/guide/networks/concepts/instance': '/identity/instances',
  '/guide/networks/instance-tokens': '/identity/instance-tokens',
  '/guide/networks/concepts/account': '/accounts/',
  '/guide/networks/concepts/api': '/api/',
  '/games/versions-and-deployments': '/deployments/',
  '/games/concepts/versions-and-deployments': '/deployments/concepts',
  '/games/versions-and-deployments/deploy': '/deployments/deploy',
  '/games/versions-and-deployments/rollback': '/deployments/rollback',
  '/games/versions-and-deployments/bundle-delivery': '/deployments/bundle-delivery',
  '/games/versions-and-deployments/controlled-updates': '/deployments/controlled-updates',
  '/games/versions-and-deployments/hostnames': '/deployments/hostnames',
  '/games/versions-and-deployments/platform-updates': '/fundamentals/platform-updates',
  '/games/versions-and-deployments/vite-plugin': '/games/configuration/vite-plugin',
  '/games/versions-and-deployments/platform-version': '/games/configuration/platform-version',
  '/games/testing/bots': '/clients/bots',
  '/games/local-development/live-view': '/clients/live-view',
  '/games/local-development/watch-and-share': '/clients/watch-and-share',
  '/games/reference/cli': '/cli/',
  '/games/glossary': '/fundamentals/glossary',
  '/games/platform/limits': '/fundamentals/limits',
  '/games/platform/performance': '/fundamentals/performance',
  '/games/platform/open-source': '/fundamentals/open-source',
  '/games/platform/decisions': '/games/design/runtimes',
  '/cloud/paper-quickstart': '/cloud/servers/paper-quickstart',
  '/cloud/get-players': '/cloud/servers/get-players',
  '/cloud/network': '/cloud/clusters/network',
  '/cloud/kubernetes': '/cloud/clusters/kubernetes',
  '/cloud/packaging': '/cloud/packages/packaging',
  '/cloud/share': '/cloud/packages/share',
  '/overview': '/fundamentals/',
  '/concepts': '/fundamentals/concepts',
  // Connect's docs were at /guide/; like every product's, they are under its URL now, beside its landing at /connect/
  '/guide': '/connect/overview',
  ...Record.fromEntries(Array.map(
    ['adoption-plan', 'advertising', 'auth-api', 'bedrock', 'compatibility', 'connectors', 'connectors/gate', 'connectors/plugin', 'domains', 'downloads',
      'joining', 'localhost', 'locations', 'login-plugin-integration', 'login-plugins', 'offline-mode', 'protections', 'quick-start', 'roadmap',
      'topologies', 'tunnels', 'use-cases', 'why'],
    (page): [string, string] => [`/guide/${page}`, page === 'connectors' ? '/connect/connectors/' : `/connect/${page}`],
  )),
}

// Earlier moves, to the address each page had then.
const earlier: Readonly<Record<string, string>> = {
  // the Akua hosting guides were at /games/<page>, then /games/hosting/<page>
  '/games/network': '/cloud/network',
  '/games/kubernetes': '/cloud/kubernetes',
  '/games/packaging': '/cloud/packaging',
  '/games/share': '/cloud/share',
  '/games/get-players': '/cloud/get-players',
  '/games/paper-quickstart': '/cloud/paper-quickstart',
  '/games/hosting': '/cloud/',
  '/games/hosting/network': '/cloud/network',
  '/games/hosting/kubernetes': '/cloud/kubernetes',
  '/games/hosting/packaging': '/cloud/packaging',
  '/games/hosting/share': '/cloud/share',
  '/games/hosting/get-players': '/cloud/get-players',
  '/games/hosting/paper-quickstart': '/cloud/paper-quickstart',
  // the Games docs took the Cloudflare layout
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
  '/guide/networks/concepts/registry': '/guide/networks/concepts/api',
}

/** Where a page that was at `to` is now: `to` itself unless it moved when the docs were split by product. */
const final = (to: string) => Option.getOrElse(Record.get(byProduct, String.replace(/(.)\/$/, '$1')(to)), () => to)

/** Every docs page that moved, by its old path, to its address today. */
export const docsRedirects: Readonly<Record<string, string>> = {...Record.map(earlier, final), ...byProduct}
