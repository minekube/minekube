# The Minekube CLI installer for Windows, as a Minekube site serves it at /install.ps1:
#
#   powershell -c "irm https://minekube.com/install.ps1 | iex"
#
# It installs Bun when it is missing (with Bun's own installer), then the CLI, `mk`, from a release with
# `bun add -g`, and its tab completion for PowerShell. Run it again to upgrade. No admin rights: everything goes into
# your user profile, and Bun's bin folder onto your user PATH.
#
#   MINEKUBE_VERSION   a release to install, as its tag names it; `latest` by default
#   MINEKUBE_RELEASES  the GitHub releases the CLI comes from; the site that serves this script sets its own
#
# install.sh is the same for macOS and Linux.
# In a scope of its own, so `irm | iex` leaves the session it runs in as it was.
& {
  $ErrorActionPreference = 'Stop'
  Set-StrictMode -Version Latest

  # The site fills these in when it serves the script (apps/website/src/pages/install.ps1.ts).
  $releases = if ($env:MINEKUBE_RELEASES) { $env:MINEKUBE_RELEASES } else { '__MINEKUBE_RELEASES__' }
  $version = if ($env:MINEKUBE_VERSION) { $env:MINEKUBE_VERSION } else { '__MINEKUBE_VERSION__' }
  if (-not $releases.StartsWith('http')) { throw 'No releases to install from: set MINEKUBE_RELEASES' }

  # Bun runs mk. Use the one on PATH, else the one Bun's installer left in ~\.bun, else install it.
  $bunHome = if ($env:BUN_INSTALL) { $env:BUN_INSTALL } else { Join-Path $HOME '.bun' }
  $bunBin = Join-Path $bunHome 'bin'
  $installedBun = $false
  $onPath = Get-Command bun -ErrorAction SilentlyContinue
  if ($onPath) {
    $bun = $onPath.Source
  } elseif (Test-Path (Join-Path $bunBin 'bun.exe')) {
    $bun = Join-Path $bunBin 'bun.exe'
  } else {
    Write-Output 'Installing Bun, which runs mk (https://bun.com)'
    # In a PowerShell of its own, as Bun's docs run it: its installer may end the session it runs in.
    $shell = (Get-Process -Id $PID).Path
    & $shell -NoProfile -ExecutionPolicy Bypass -Command 'irm https://bun.sh/install.ps1 | iex' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Bun's installer failed with exit code $LASTEXITCODE" }
    $bun = Join-Path $bunBin 'bun.exe'
    $installedBun = $true
  }

  $url = if ($version -eq 'latest') { "$releases/latest/download/minekube-cli.tgz" } else { "$releases/download/$version/minekube-cli.tgz" }
  Write-Output "Installing mk from $url"
  # Bun downloads the URL again on every run, so a run with `latest` upgrades.
  & $bun add -g $url | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "bun add -g failed with exit code $LASTEXITCODE" }

  $bin = (& $bun pm bin -g | Out-String).Trim()
  # On your user PATH for every new terminal, and in this one's for the rest of this run.
  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  $entries = if ($userPath) { $userPath -split ';' } else { @() }
  $wasOnPath = ($env:Path -split ';') -contains $bin
  if ($entries -notcontains $bin) {
    [Environment]::SetEnvironmentVariable('Path', (@($entries | Where-Object { $_ }) + $bin) -join ';', 'User')
  }
  if (-not $wasOnPath) { $env:Path = "$bin;$env:Path" }

  # Quietly, and never failing the install: tab completion is a convenience.
  & { $ErrorActionPreference = 'SilentlyContinue'; & (Join-Path $bin 'mk.exe') completions install --shell powershell *> $null }

  if ($wasOnPath -and -not $installedBun) {
    Write-Output 'Done. Run: mk login'
  } else {
    Write-Output 'Done. Open a new terminal, then run: mk login'
  }
}
