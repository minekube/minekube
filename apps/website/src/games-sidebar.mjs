// The Minekube Games docs sidebar, laid out like the Cloudflare Workers docs: one group per section folder, each
// opening on its own index page, in the order a developer needs them. astro.config.mjs passes it to Starlight, and
// the DirectoryListing component lists a section's pages from it, so the sidebar and the listings never drift.
// A page that is designed but not built carries a Planned badge here and a status note on the page.

const planned = {text: 'Planned', variant: 'caution'}
const preview = {text: 'Preview', variant: 'note'}

export const gamesSidebar = [
  {label: 'Overview', link: '/games/overview'},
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
    label: 'Write games',
    items: [
      {label: 'Overview', link: '/games/write/'},
      {label: 'Game structure', link: '/games/write/game-structure'},
      {label: 'Games as Effect components', link: '/games/write/effect-model'},
      {label: 'Paper from TypeScript', link: '/games/write/paper-api'},
      {label: 'Network bundles', link: '/games/write/network-bundles'},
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
    label: 'Networks',
    items: [
      {label: 'Overview', link: '/games/networks/'},
      {label: 'Network model', link: '/games/networks/network-model'},
      {label: 'Labels and selectors', link: '/games/networks/labels'},
      {label: 'Connector, relay and registry', link: '/games/networks/connectivity'},
    ],
  },
  {
    label: 'Versions and deployments',
    items: [
      {label: 'Overview', link: '/games/versions-and-deployments/'},
    ],
  },
  {
    label: 'Hosting',
    items: [
      {label: 'Overview', link: '/games/hosting'},
      {label: 'Host on a cluster', link: '/games/hosting/network'},
      {label: 'Run on your own Kubernetes', link: '/games/hosting/kubernetes'},
      {label: 'Package your game', link: '/games/hosting/packaging'},
      {label: 'Share your game', link: '/games/hosting/share'},
      {label: 'Get players', link: '/games/hosting/get-players'},
      {label: 'Paper quick start', link: '/games/hosting/paper-quickstart'},
    ],
  },
  {
    label: 'Platform',
    items: [
      {label: 'Overview', link: '/games/platform/'},
      {label: 'Architecture', link: '/games/platform/architecture'},
      {label: 'The real API', link: '/games/platform/real-api'},
      {label: 'Supported platforms', link: '/games/platform/supported-platforms'},
      {label: 'Decisions', link: '/games/platform/decisions'},
    ],
  },
  {
    label: 'Reference',
    items: [
      {label: 'Overview', link: '/games/reference/'},
      {label: 'CLI', link: '/games/reference/cli'},
      {label: 'Runtime messages', link: '/games/reference/runtime-messages'},
    ],
  },
  {
    label: 'Examples',
    items: [
    ],
  },
]

// Pages that moved when the Games docs took the Workers layout, for the site's redirect map (real 301s), so every
// old URL keeps working.
export const gamesRedirects = {
  '/games/game-structure': '/games/write/game-structure',
  '/games/paper-api': '/games/write/paper-api',
  '/games/network-bundles': '/games/write/network-bundles',
  '/games/devtools': '/games/testing/devtools',
  '/games/labels': '/games/networks/labels',
  '/games/deploy': '/games/versions-and-deployments/',
  '/games/cli': '/games/reference/cli',
  '/games/platforms': '/games/platform/supported-platforms',
  '/games/how-it-works': '/games/platform/',
  '/games/how-it-works/architecture': '/games/platform/architecture',
  '/games/how-it-works/real-api': '/games/platform/real-api',
  '/games/how-it-works/typescript-and-effect': '/games/write/effect-model',
  '/games/how-it-works/live-swap': '/games/local-development/live-swap',
  '/games/how-it-works/networks': '/games/networks/network-model',
  '/games/how-it-works/connectivity': '/games/networks/connectivity',
  '/games/how-it-works/decisions': '/games/platform/decisions',
}
