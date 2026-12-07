// The Connect plugin downloads, shared by the home page downloads, the docs overview and every other download button.
// The latest release is read once per build (src/plugins/connector-release.ts; visitors' browsers make no GitHub
// request). If GitHub cannot be reached during the build, the version and the file sizes are simply left out.
import {Array, Number} from 'effect'

export const releaseUrl = 'https://github.com/minekube/connect-java/releases/download/latest'

export type Platform = {name: string; icon: string; file: string; links: [string, string][]}
export const platforms: Platform[] = [
  {name: 'Paper / Spigot', icon: '/images/logos/paper-96.webp', file: 'connect-spigot.jar', links: [['Java plugin connector', '/connect/connectors/plugin'], ['All downloads', '/connect/downloads'], ['Join your server', '/connect/joining']]},
  {name: 'Velocity', icon: '/images/logos/velocity-96.webp', file: 'connect-velocity.jar', links: [['Java plugin connector', '/connect/connectors/plugin'], ['All downloads', '/connect/downloads'], ['Join your server', '/connect/joining']]},
  {name: 'BungeeCord', icon: '/images/logos/spigot-96.webp', file: 'connect-bungee.jar', links: [['Java plugin connector', '/connect/connectors/plugin'], ['All downloads', '/connect/downloads'], ['Join your server', '/connect/joining']]},
  {name: 'Gate', icon: '/images/logos/minekube-96.webp', file: '', links: [['Gate connector', '/connect/connectors/gate'], ['Forwarding and topologies', '/connect/topologies'], ['Join your server', '/connect/joining']]},
]

/** The latest release as the build read it: its version and each file's size, empty where GitHub did not answer. */
export interface Release {
  readonly version: string
  readonly sizes: Readonly<Record<string, number>>
}

/** How a release's files are labelled on the download buttons. */
export const describeRelease = (release: Release) => {
  // "59 MB", as GitHub lists release assets (1 MB = 1024 KB); empty when the size is unknown.
  const fileSize = (file: string) => {
    const size = release.sizes[file]
    return size === undefined ? '' : `${Number.round(size / 1048576, 0)} MB`
  }
  // ["v0.16.0", "59 MB"] for a release file; the parts the build could not read are left out.
  const fileMetaParts = (file: string) => Array.filter([release.version === '' ? '' : `v${release.version}`, fileSize(file)], (part) => part !== '')
  // "v0.16.0 · 59 MB"
  const fileMeta = (file: string) => Array.join(fileMetaParts(file), ' · ')
  return {version: release.version, fileMeta, fileMetaParts}
}
