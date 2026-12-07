#!/usr/bin/env bash
# The Minekube CLI installer for macOS and Linux, as a Minekube site serves it at /install:
#
#   curl -fsSL https://minekube.com/install | bash
#
# It installs Bun when it is missing (with Bun's own installer), then the CLI, `mk`, from a release with
# `bun add -g`, and its tab completion. Run it again to upgrade. No sudo: everything goes into your home.
#
#   MINEKUBE_VERSION   a release to install, as its tag names it; `latest` by default
#   MINEKUBE_RELEASES  the GitHub releases the CLI comes from; the site that serves this script sets its own
#
# install.ps1 is the same for Windows.
set -euo pipefail

# The site fills these in when it serves the script (apps/website/src/pages/install.ts).
releases="${MINEKUBE_RELEASES:-__MINEKUBE_RELEASES__}"
version="${MINEKUBE_VERSION:-__MINEKUBE_VERSION__}"

fail() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

case "$(uname -s)" in
  Darwin | Linux) ;;
  *) fail "this installer is for macOS and Linux; on Windows, run install.ps1 in PowerShell" ;;
esac
[[ "$releases" == http* ]] || fail "no releases to install from: set MINEKUBE_RELEASES"

# Bun runs mk. Use the one on PATH, else the one Bun's installer left in ~/.bun, else install it.
bun_home="${BUN_INSTALL:-$HOME/.bun}"
installed_bun=false
if command -v bun >/dev/null 2>&1; then
  bun="$(command -v bun)"
elif [[ -x "$bun_home/bin/bun" ]]; then
  bun="$bun_home/bin/bun"
else
  echo "Installing Bun, which runs mk (https://bun.com)"
  curl -fsSL https://bun.sh/install | bash >/dev/null
  bun="$bun_home/bin/bun"
  installed_bun=true
fi

if [[ "$version" == latest ]]; then
  url="$releases/latest/download/minekube-cli.tgz"
else
  url="$releases/download/$version/minekube-cli.tgz"
fi
echo "Installing mk from $url"
# Bun downloads the URL again on every run, so a run with `latest` upgrades. Its output only when it fails.
if ! log="$("$bun" add -g "$url" 2>&1)"; then
  printf '%s\n' "$log" >&2
  fail "bun add -g $url failed"
fi

bin="$("$bun" pm bin -g)"
"$bin/mk" completions install >/dev/null 2>&1 || true

if [[ ":$PATH:" == *":$bin:"* ]]; then
  echo "Done. Run: mk login"
elif [[ "$installed_bun" == true ]]; then
  # Bun's installer added its bin folder to your shell's profile.
  echo "Done. Open a new terminal, then run: mk login"
else
  echo "Done. Add $bin to your PATH with this line in your shell's profile (~/.zshrc, ~/.bashrc), open a new terminal, then run mk login:"
  echo "  export PATH=\"$bin:\$PATH\""
fi
