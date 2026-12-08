#!/usr/bin/env bash
# The Minekube CLI installer for macOS and Linux, as a Minekube site serves it at /install:
#
#   curl -fsSL https://minekube.com/install | bash
#   curl -fsSL https://minekube.com/install | bash -s -- v1.2.3    a release by its tag; --help says what it takes
#
# It installs Bun when it is missing (with Bun's own installer) and upgrades one too old to run mk, then installs the
# CLI, `mk`, from a release with `bun add -g`, once its download matches the release's SHA256SUMS, and its tab
# completion. Run again, it updates mk to the latest release, or says it is the latest already (as `mk upgrade`
# does). No sudo: everything goes into your home.
#
#   MINEKUBE_VERSION   a release to install, as its tag names it, like the argument; `latest` by default
#   MINEKUBE_RELEASES  the GitHub releases the CLI comes from; the site that serves this script sets its own
#   NO_COLOR           no colors; there are none either when the output is no terminal
#
# install.ps1 is the same for Windows. Everything runs from `main` on the last line, so a download cut short runs
# nothing.
set -euo pipefail

# The site fills this in when it serves the script (apps/website/src/pages/install.ts).
site_releases='__MINEKUBE_RELEASES__'
# The oldest Bun that runs mk: engines.bun in tools/minekube-cli/package.json.
bun_floor=1.4.4
# Where the CLI's package stays once it matches SHA256SUMS: Bun's global install refers to it.
keep="$HOME/.minekube/cli"
# Colors only on a terminal, and never with NO_COLOR (https://no-color.org): main sets them.
red='' green='' dim='' bold='' plain='' plain_error=''

# Records the release just found the latest as mk's update notice keeps its last check (update-check.json in the
# Minekube home, as mk upgrade does), so the notice does not name the release this one replaced. Never failing.
record_latest() {
  local dir="${MINEKUBE_HOME:-$HOME/.minekube}"
  { mkdir -p "$dir" && printf '{"latest":"%s","checkedAt":%s000}\n' "$1" "$(date +%s)" >"$dir/update-check.json"; } 2>/dev/null || true
}

fail() {
  printf '%serror%s: %s\n' "$red" "$plain_error" "$*" >&2
  exit 1
}

usage() {
  cat <<'USAGE'
Installs mk, the Minekube CLI, into your home, and Bun, which runs it, when it is missing. Run it again to update mk.

  curl -fsSL <site>/install | bash                   the newest release
  curl -fsSL <site>/install | bash -s -- v1.2.3      the release with this tag

  MINEKUBE_VERSION   a release's tag, as the argument gives it
  MINEKUBE_RELEASES  the GitHub releases mk comes from
  NO_COLOR           no colors
USAGE
}

# $1 with ~ for the home folder, as a person reads it.
tildify() {
  if [[ "$1" == "$HOME"/* ]]; then
    # shellcheck disable=SC2088 # a ~ to read, not to expand.
    printf '~/%s' "${1#"$HOME"/}"
  else
    printf '%s' "$1"
  fi
}

# Whether Bun version $1 is older than $2: major.minor.patch, any -prerelease or +build left out.
older_than() {
  local have want i
  IFS=. read -r -a have <<<"${1%%[-+]*}"
  IFS=. read -r -a want <<<"${2%%[-+]*}"
  for i in 0 1 2; do
    if ((${have[i]:-0} < ${want[i]:-0})); then return 0; fi
    if ((${have[i]:-0} > ${want[i]:-0})); then return 1; fi
  done
  return 1
}

bun_version() {
  local version
  version="$("$1" --version)"
  [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+ ]] || fail "$1 --version says \"$version\", not a version"
  printf '%s' "$version"
}

# $1 into the file $2, over the protocol in $proto only, TLS 1.2 or newer.
download() {
  curl --proto "$proto" --tlsv1.2 -fsSL --retry 2 -o "$2" "$1"
}

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d ' ' -f 1
  else
    shasum -a 256 "$1" | cut -d ' ' -f 1
  fi
}

# Whether the shell profile $1 puts the folder $2 on PATH: by its path, from $HOME or ~, or as $BUN_INSTALL/bin, as
# Bun's installer writes it, when $2 is the bin folder of the Bun home $3. A line commented out does not count.
on_path_in() {
  [[ -f "$1" ]] || return 1
  local forms=(-e "$2")
  # shellcheck disable=SC2088 # $HOME and ~ as a profile has them, not expanded.
  if [[ "$2" == "$HOME"/* ]]; then forms+=(-e "\$HOME/${2#"$HOME"/}" -e "~/${2#"$HOME"/}"); fi
  # shellcheck disable=SC2016 # $BUN_INSTALL as Bun's installer writes it, not expanded.
  if [[ "$2" == "$3/bin" ]]; then forms+=(-e '$BUN_INSTALL/bin'); fi
  grep -qF "${forms[@]}" < <(grep -v '^[[:space:]]*#' "$1")
}

main() {
  if [[ -t 1 && -z "${NO_COLOR:-}" ]]; then
    green=$'\033[0;32m' dim=$'\033[0;2m' bold=$'\033[1m' plain=$'\033[0m'
  fi
  if [[ -t 2 && -z "${NO_COLOR:-}" ]]; then
    red=$'\033[0;31m' plain_error=$'\033[0m'
  fi
  local releases="${MINEKUBE_RELEASES:-$site_releases}"
  local version="${MINEKUBE_VERSION:-latest}"
  case "${1:-}" in
    -h | --help)
      usage
      return
      ;;
    -*) fail "$1 is no option of this installer; --help says what it takes" ;;
    ?*) version="$1" ;;
  esac
  (($# <= 1)) || fail "it takes one argument, a release's tag, such as v1.2.3; --help says what it takes"

  case "$(uname -s)" in
    Darwin | Linux) ;;
    *) fail "this installer is for macOS and Linux; on Windows, run install.ps1 in PowerShell" ;;
  esac
  # https, or http only to this machine (a release served for a test).
  if [[ "$releases" == https://* ]]; then
    proto='=https'
  elif [[ "$releases" =~ ^http://(localhost|127\.0\.0\.1)(:[0-9]+)?(/|$) ]]; then
    proto='=http'
  elif [[ "$releases" == http* ]]; then
    fail "MINEKUBE_RELEASES must be an https:// URL, not $releases"
  else
    fail "no releases to install from: set MINEKUBE_RELEASES"
  fi
  [[ "$version" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || fail "MINEKUBE_VERSION must be a release's tag, such as v1.2.3, or latest, not $version"
  command -v curl >/dev/null 2>&1 || fail "curl is needed to download mk: install it, then run this again"
  command -v sha256sum >/dev/null 2>&1 || command -v shasum >/dev/null 2>&1 ||
    fail "sha256sum or shasum is needed to check the download: install coreutils, then run this again"

  # Bun runs mk. Use the one on PATH, else the one Bun's installer left in ~/.bun, else install it.
  local bun_home="${BUN_INSTALL:-$HOME/.bun}" bun installed_bun=false
  if command -v bun >/dev/null 2>&1; then
    bun="$(command -v bun)"
  elif [[ -x "$bun_home/bin/bun" ]]; then
    bun="$bun_home/bin/bun"
  else
    command -v unzip >/dev/null 2>&1 || fail "unzip is needed to install Bun, which runs mk: install it, then run this again"
    echo "${dim}Installing Bun, which runs mk (https://bun.com), with its installer:${plain}"
    # What it says, indented: the shell profile it added Bun's bin folder to, or the lines to add yourself.
    if ! curl --proto '=https' --tlsv1.2 -fsSL https://bun.sh/install | bash | sed 's/^/  /'; then
      fail "Bun's installer failed; what it said is above"
    fi
    bun="$bun_home/bin/bun"
    [[ -x "$bun" ]] || fail "Bun's installer left no bun in $(tildify "$bun_home/bin"); what it said is above"
    installed_bun=true
  fi
  local have log
  have="$(bun_version "$bun")"
  if older_than "$have" "$bun_floor"; then
    echo "Bun $have is older than $bun_floor, which mk needs: upgrading it with bun upgrade"
    if ! log="$("$bun" upgrade 2>&1)"; then printf '%s\n' "$log" >&2; fi
    have="$(bun_version "$bun")"
    if older_than "$have" "$bun_floor"; then
      fail "mk needs Bun $bun_floor or newer, and $(tildify "$bun") is $have: upgrade it, then run this again"
    fi
  fi

  # The release to install: the tag given, or the one the releases' latest page redirects to, which names the build.
  local build="$version"
  if [[ "$version" == latest ]]; then
    local resolved
    resolved="$(curl --proto "$proto" --tlsv1.2 -fsS --retry 2 -o /dev/null -w '%{redirect_url}' "$releases/latest")" ||
      fail "could not reach $releases/latest"
    [[ "$resolved" =~ /releases/tag/([A-Za-z0-9][A-Za-z0-9._-]*)$ ]] || fail "$releases/latest names no release"
    build="${BASH_REMATCH[1]}"
  fi
  # The build of the mk installed already, if any, as its --version says it: the same one is not installed again.
  local bin had=''
  bin="$("$bun" pm bin -g)"
  if [[ -x "$bin/mk" ]]; then
    local said
    said="$(PATH="$(dirname "$bun"):$PATH" MINEKUBE_NO_UPDATE_CHECK=1 "$bin/mk" --version 2>/dev/null || true)"
    if [[ "$said" =~ \(build\ ([^\)]+)\) ]]; then had="${BASH_REMATCH[1]}"; fi
  fi
  if [[ "$had" == "$build" ]]; then
    if [[ "$version" == latest ]]; then
      record_latest "$build"
      echo "mk $build is already the latest."
    else
      echo "mk $build is already installed."
    fi
    return
  fi

  local base="$releases/download/$build"
  local url="$base/minekube-cli.tgz"
  echo "${dim}Installing mk from $url${plain}"
  work="$(mktemp -d)"
  trap 'rm -rf "$work"' EXIT
  download "$base/SHA256SUMS" "$work/SHA256SUMS" || fail "could not download $base/SHA256SUMS"
  download "$url" "$work/minekube-cli.tgz" || fail "could not download $url"
  local want got
  want="$(awk '$2 == "minekube-cli.tgz" { print $1; exit }' "$work/SHA256SUMS")"
  [[ -n "$want" ]] || fail "$base/SHA256SUMS has no minekube-cli.tgz"
  got="$(sha256 "$work/minekube-cli.tgz")"
  [[ "$got" == "$want" ]] || fail "$url does not match $base/SHA256SUMS, so it is not installed"
  mkdir -p "$keep"
  mv -f "$work/minekube-cli.tgz" "$keep/minekube-cli.tgz"
  # Its output only when it fails.
  if ! log="$("$bun" add -g "$keep/minekube-cli.tgz" 2>&1)"; then
    printf '%s\n' "$log" >&2
    fail "bun add -g $(tildify "$keep/minekube-cli.tgz") failed"
  fi
  if [[ "$version" == latest ]]; then record_latest "$build"; fi
  if [[ -n "$had" ]]; then
    echo "${green}Updated mk from $had to $build.${plain}"
    return
  fi

  # Never failing the install: tab completion is a convenience. What it says is worth reading. With Bun's folder on
  # PATH, for mk's #!/usr/bin/env bun on a machine whose PATH has no Bun yet.
  PATH="$(dirname "$bun"):$PATH" "$bin/mk" completions install ||
    echo "Tab completion is not set up: run mk completions install to try again."

  if [[ ":$PATH:" == *":$bin:"* ]]; then
    echo "${green}Done.${plain} Run: ${bold}mk login${plain}"
    return
  fi
  # Not on PATH in this shell: the profile of the person's shell has it already, or they add it there.
  local profile line from_home="$bin" profiles=()
  if [[ "$bin" == "$HOME"/* ]]; then from_home="\$HOME/${bin#"$HOME"/}"; fi
  case "$(basename "${SHELL:-sh}")" in
    zsh) profile="$HOME/.zshrc" line="export PATH=\"$from_home:\$PATH\"" ;;
    bash)
      # A terminal on macOS starts a login shell, which reads ~/.bash_profile, and Bun's installer adds to it or else to
      # ~/.bashrc, which it may source: either has it there.
      profile="$HOME/.bashrc"
      if [[ "$(uname -s)" == Darwin ]]; then profile="$HOME/.bash_profile" profiles=("$HOME/.bashrc"); fi
      line="export PATH=\"$from_home:\$PATH\""
      ;;
    fish) profile="$HOME/.config/fish/config.fish" line="set --export PATH \"$from_home\" \$PATH" ;;
    *) profile="$HOME/.profile" line="export PATH=\"$from_home:\$PATH\"" ;;
  esac
  local has=false candidate
  for candidate in "$profile" ${profiles[@]+"${profiles[@]}"}; do
    if on_path_in "$candidate" "$bin" "$bun_home"; then has=true; fi
  done
  if [[ "$has" == true ]]; then
    echo "${green}Done.${plain} Open a new terminal, then run: ${bold}mk login${plain}"
  elif [[ "$installed_bun" == true ]]; then
    echo "${green}Done.${plain} Add Bun's bin folder to your PATH as Bun's installer says above, open a new terminal, then run: ${bold}mk login${plain}"
  else
    echo "${green}Done.${plain} Add $(tildify "$bin") to your PATH with this line in $(tildify "$profile"), open a new terminal, then run: ${bold}mk login${plain}"
    echo "  ${bold}${line}${plain}"
  fi
}

main "$@"
