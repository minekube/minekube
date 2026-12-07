// The installers of the Minekube CLI the site serves: tools/minekube-cli/install.sh at /install and install.ps1 at
// /install.ps1 (src/pages/install.ts, install.ps1.ts), as plain text, with the releases they install from filled in.
import {Config, Effect, Option, Schema, String} from 'effect'

/** The releases' URL as it goes into a script: https, and nothing a shell or PowerShell string would read as code. */
const safeReleases = /^https:\/\/[A-Za-z0-9./_-]+$/

export class InstallerReleasesInvalid extends Schema.TaggedError<InstallerReleasesInvalid, {readonly brand: unique symbol}>()(
  'InstallerReleasesInvalid',
  {message: Schema.String},
) {}

/**
 * The GitHub releases the installers install the CLI from, read when the site is built: SITE_INSTALLER_RELEASES, else the
 * releases of the repository GitHub Actions builds the site in, so a fork's site serves an installer of its own
 * releases, else Minekube's. A URL that is not https or has characters it does not need fails the build. The
 * installers install the newest release; a release to pin is the person's choice when they run one (MINEKUBE_VERSION).
 */
export const installerReleases = Effect.gen(function* () {
  const given = yield* Config.option(Config.String('SITE_INSTALLER_RELEASES'))
  const server = yield* Config.option(Config.String('GITHUB_SERVER_URL'))
  const repository = yield* Config.option(Config.String('GITHUB_REPOSITORY'))
  const built = Option.zipWith(server, repository, (server, repository) => `${server}/${repository}/releases`)
  const releases = String.replace(/\/+$/, '')(Option.getOrElse(Option.orElse(given, () => built), () => 'https://github.com/minekube/minekube/releases'))
  if (!safeReleases.test(releases)) {
    return yield* InstallerReleasesInvalid.make({
      message: `The installers' releases must be an https URL of letters, digits and . / _ -, not ${releases}: set SITE_INSTALLER_RELEASES`,
    })
  }
  return releases
})

/** An installer's source with `releases` where it says `__MINEKUBE_RELEASES__`. */
export const renderInstaller = (given: {readonly source: string; readonly releases: string}) =>
  // A function, so `$&` and the like in the URL stay as they are; Effect's String.replaceAll takes only a string.
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- see above.
  given.source.replaceAll('__MINEKUBE_RELEASES__', () => given.releases)

/** An installer as the site serves it: the site is static, so this runs when it is built. */
export const installerResponse = (source: string) =>
  new Response(renderInstaller({source, releases: Effect.runSync(installerReleases)}), {headers: {'content-type': 'text/plain; charset=utf-8'}})
