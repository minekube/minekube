// The installers of the Minekube CLI the site serves: tools/minekube-cli/install.sh at /install and install.ps1 at
// /install.ps1 (src/pages/install.ts, install.ps1.ts), as plain text, with the releases they install from filled in.
import {Config, Effect, String} from 'effect'

/**
 * Where the installers install the CLI from: the GitHub releases MINEKUBE_RELEASES names when the site is built, this
 * repository's by default, so a fork's site serves an installer of its own releases; and MINEKUBE_VERSION, a release
 * to pin, else `latest`.
 */
export const installerRelease = Effect.runSync(Effect.gen(function* () {
  const releases = yield* Config.String('MINEKUBE_RELEASES').pipe(Config.withDefault('https://github.com/minekube/minekube/releases'))
  const version = yield* Config.String('MINEKUBE_VERSION').pipe(Config.withDefault('latest'))
  return {releases: String.replace(/\/+$/, '')(releases), version}
}))

/** An installer's source with the release filled in where it says `__MINEKUBE_RELEASES__` and `__MINEKUBE_VERSION__`. */
export const renderInstaller = (given: {readonly source: string; readonly releases: string; readonly version: string}) =>
  String.replaceAll('__MINEKUBE_VERSION__', given.version)(String.replaceAll('__MINEKUBE_RELEASES__', given.releases)(given.source))

/** An installer as the site serves it. */
export const installerResponse = (source: string) =>
  new Response(renderInstaller({source, ...installerRelease}), {headers: {'content-type': 'text/plain; charset=utf-8'}})
