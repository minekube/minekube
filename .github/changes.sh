#!/usr/bin/env bash
# What changed from <base> to <head> (default HEAD), as CI's jobs need to know it (the `changes` job in
# workflows/ci.yml, and matrix.yml's nightly run): `key=true|false` lines for $GITHUB_OUTPUT. Without a base, or when
# a change touches CI itself (ci.yml, natives.yml or this script), everything counts as changed.
#
#   code     anything `check` checks: all but the website (save what other code imports), docs, agent guidance,
#            Markdown and the other workflows
#   jvm      the runtimes' Kotlin and Gradle builds, or the Rust their tests load: `check` runs the Gradle tests
#   gradle   the runtimes' Gradle builds (build scripts, properties, wrapper), so their dependencies: `check` saves the
#            Gradle home for every job to restore
#   windows  the CLI, its installers, the packages it bundles and their dependencies: the `windows` job runs
#   ships    anything a release is built from: all of `code` but the hub, the web app, the website, infra, examples
#
# Markdown under tools/minekube-cli/template and packages ships (in `mk init`'s projects and the SDK tarballs). A path
# no rule names counts as code that ships, so a new folder is checked and released until a rule says otherwise.
set -euo pipefail

base=${1:-}
head=${2:-HEAD}

everything() {
  printf '%s=true\n' code jvm gradle windows ships
  exit 0
}

[[ -n $base ]] || everything
files=$(git diff --name-only --no-renames "$base" "$head")
grep -qE '^\.github/(workflows/(ci|natives)\.yml|changes\.sh)$' <<<"$files" && everything

# Nothing but the website job (which always runs) checks these. The website's code that code elsewhere imports is not
# among them: infra deploys its Worker (worker/, which reads src/redirects.ts), and the installer tests render
# src/installers.ts.
imported='^apps/website/(worker/|src/(redirects|installers)\.ts$|package\.json$)'
quiet='^(apps/website/|docs/|\.agents/|\.claude/|\.mcp\.json$|\.github/workflows/(matrix|relay-image)\.yml$)'
markdown='\.mdx?$'
shipped_markdown='^(tools/minekube-cli/template/|packages/)'
# Checked, but in no release: deployed by infra (the hub, the website), or only in this repository.
unshipped='^(apps/(hub|web|website)/|infra/|examples/)'
rust='^(Cargo\.(toml|lock)$|rustfmt\.toml$|\.cargo/|packages/(connect-wire|connector)/|apps/relay/)'
jvm='^apps/(paper-runtime|velocity-runtime|minestom-runtime|fabric-runtime|runtime-core)/'
gradle='^apps/(paper-runtime|velocity-runtime|minestom-runtime|fabric-runtime|runtime-core)/([^/]+\.gradle\.kts|gradle\.properties|gradle/)'
windows='^(apps/website/src/installers\.ts$|tools/minekube-cli/|packages/|package\.json$|bun\.lock$|bunfig\.toml$|tsconfig[^/]*\.json$|\.gitattributes$)'

code=false jvm_changed=false gradle_changed=false windows_changed=false ships=false
while IFS= read -r file; do
  [[ -n $file ]] || continue
  if ! [[ $file =~ $imported ]] && { [[ $file =~ $quiet ]] || { [[ $file =~ $markdown ]] && ! [[ $file =~ $shipped_markdown ]]; }; }; then continue; fi
  code=true
  [[ $file =~ $unshipped ]] || ships=true
  if [[ $file =~ $jvm || $file =~ $rust ]]; then jvm_changed=true; fi
  if [[ $file =~ $gradle ]]; then gradle_changed=true; fi
  if [[ $file =~ $windows ]]; then windows_changed=true; fi
done <<<"$files"

printf 'code=%s\njvm=%s\ngradle=%s\nwindows=%s\nships=%s\n' "$code" "$jvm_changed" "$gradle_changed" "$windows_changed" "$ships"
