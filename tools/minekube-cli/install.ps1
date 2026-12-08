# The Minekube CLI installer for Windows, as a Minekube site serves it at /install.ps1:
#
#   powershell -c "irm https://minekube.com/install.ps1 | iex"
#   & ([scriptblock]::Create((irm https://minekube.com/install.ps1))) -Version v1.2.3    a release by its tag; -Help
#
# It installs Bun when it is missing (with Bun's own installer) and upgrades one too old to run mk, then installs the
# CLI, `mk`, from a release with `bun add -g`, once its download matches the release's SHA256SUMS, and its tab
# completion for PowerShell. Run again, it updates mk to the latest release, or says it is the latest already (as
# `mk upgrade` does). No admin rights: everything goes into your user profile, and Bun's bin folder onto your user PATH.
#
#   MINEKUBE_VERSION   a release to install, as its tag names it, like -Version; `latest` by default
#   MINEKUBE_RELEASES  the GitHub releases the CLI comes from; the site that serves this script sets its own
#   NO_COLOR           no colors; there are none either when the output is no console that shows them
#
# install.sh is the same for macOS and Linux.
# In a scope of its own, so `irm | iex` leaves the session it runs in as it was; `iex` parses all of it before it runs
# any, so a download cut short runs nothing. The arguments of a script block made from it, or of the file, reach it
# with @args; iex runs what it reads with none, so under `irm | iex` it takes none of what ran iex.
& {
  [CmdletBinding()] param([string]$Version, [switch]$Help)
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  Set-StrictMode -Version Latest

  # The site fills this in when it serves the script (apps/website/src/pages/install.ps1.ts).
  $releases = if ($env:MINEKUBE_RELEASES) { $env:MINEKUBE_RELEASES } else { '__MINEKUBE_RELEASES__' }
  # PowerShell's names know no case: this is -Version itself, given or else from the environment.
  $version = if ($Version) { $Version } elseif ($env:MINEKUBE_VERSION) { $env:MINEKUBE_VERSION } else { 'latest' }
  if ($Help) {
    Write-Output @'
Installs mk, the Minekube CLI, into your user profile, and Bun, which runs it, when it is missing. Run it again to update mk.

  irm <site>/install.ps1 | iex                                                the newest release
  & ([scriptblock]::Create((irm <site>/install.ps1))) -Version v1.2.3         the release with this tag

  MINEKUBE_VERSION   a release's tag, as -Version gives it
  MINEKUBE_RELEASES  the GitHub releases mk comes from
  NO_COLOR           no colors
'@
    return
  }
  # Colors only on a console that shows them, and never with NO_COLOR (https://no-color.org).
  # A host without SupportsVirtualTerminal, such as the ISE, shows none.
  $colors = -not $env:NO_COLOR -and -not [Console]::IsOutputRedirected -and $Host.UI.PSObject.Properties['SupportsVirtualTerminal'] -and $Host.UI.SupportsVirtualTerminal
  $done = if ($colors) { "$([char]27)[0;32mDone.$([char]27)[0m" } else { 'Done.' }
  # The oldest Bun that runs mk: engines.bun in tools/minekube-cli/package.json.
  $bunFloor = '1.4.4'
  # Where the CLI's package stays once it matches SHA256SUMS: Bun's global install refers to it.
  $keep = Join-Path $HOME '.minekube\cli'

  # Records the release just found the latest as mk's update notice keeps its last check (update-check.json in the
  # Minekube home, as mk upgrade does), so the notice does not name the release this one replaced. Never failing.
  $recordLatest = {
    param($latest)
    try {
      # A relative MINEKUBE_HOME is from this folder, as mk reads it.
      $minekubeHome = if ($env:MINEKUBE_HOME) { [IO.Path]::GetFullPath([IO.Path]::Combine($PWD.Path, $env:MINEKUBE_HOME)) } else { Join-Path $HOME '.minekube' }
      New-Item -ItemType Directory -Force -Path $minekubeHome | Out-Null
      $checkedAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
      [IO.File]::WriteAllText((Join-Path $minekubeHome 'update-check.json'), "{""latest"":""$latest"",""checkedAt"":$checkedAt}`n")
    } catch {}
  }

  # https, or http only to this machine (a release served for a test).
  if ($releases -notmatch '^https?://') { throw 'No releases to install from: set MINEKUBE_RELEASES' }
  if ($releases -notmatch '^https://' -and $releases -notmatch '^http://(localhost|127\.0\.0\.1)(:[0-9]+)?(/|$)') {
    throw "MINEKUBE_RELEASES must be an https:// URL, not $releases"
  }
  if ($version -cnotmatch '^[A-Za-z0-9][A-Za-z0-9._-]*$') { throw "MINEKUBE_VERSION must be a release's tag, such as v1.2.3, or latest, not $version" }

  # Bun runs mk. Use the one on PATH, else the one Bun's installer left in ~\.bun, else install it.
  $bunHome = if ($env:BUN_INSTALL) { $env:BUN_INSTALL } else { Join-Path $HOME '.bun' }
  $bunBin = Join-Path $bunHome 'bin'
  $installedBun = $false
  $onPath = Get-Command bun -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($onPath) {
    $bun = $onPath.Source
  } elseif (Test-Path (Join-Path $bunBin 'bun.exe')) {
    $bun = Join-Path $bunBin 'bun.exe'
  } else {
    Write-Output 'Installing Bun, which runs mk (https://bun.com), with its installer:'
    # In a PowerShell of its own, as Bun's docs run it: its installer may end the session it runs in. TLS 1.2, which
    # Windows PowerShell 5.1 may not offer by default. What it says, indented: why it failed, such as a Windows or a
    # processor Bun does not run on, which it says without an exit code.
    $shell = (Get-Process -Id $PID).Path
    & $shell -NoProfile -ExecutionPolicy Bypass -Command '[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12; irm https://bun.sh/install.ps1 | iex' | ForEach-Object { "  $_" }
    if ($LASTEXITCODE -ne 0) { throw "Bun's installer failed with exit code $LASTEXITCODE; what it said is above" }
    $bun = Join-Path $bunBin 'bun.exe'
    if (-not (Test-Path $bun)) { throw "Bun's installer left no bun.exe in $bunBin; what it said is above" }
    $installedBun = $true
  }
  # Its version without a -prerelease or +build.
  $bunVersion = {
    $text = (& $bun --version | Out-String).Trim()
    if ($text -notmatch '^([0-9]+\.[0-9]+\.[0-9]+)') { throw "$bun --version says `"$text`", not a version" }
    @{ Text = $text; Version = [version]$Matches[1] }
  }
  $have = & $bunVersion
  if ($have.Version -lt [version]$bunFloor) {
    Write-Output "Bun $($have.Text) is older than $bunFloor, which mk needs: upgrading it with bun upgrade"
    # Its output only when it fails.
    $log = & { $ErrorActionPreference = 'Continue'; & $bun upgrade 2>&1 | ForEach-Object { "$_" } }
    if ($LASTEXITCODE -ne 0) { $log | Write-Output }
    $have = & $bunVersion
    if ($have.Version -lt [version]$bunFloor) { throw "mk needs Bun $bunFloor or newer, and $bun is $($have.Text): upgrade it, then run this again" }
  }

  # TLS 1.2 or newer for every download, as the session had it after.
  $protocols = [Net.ServicePointManager]::SecurityProtocol
  # The release to install: the tag given, or the one the releases' latest page redirects to, which names the build.
  $build = $version
  if ($version -eq 'latest') {
    try {
      [Net.ServicePointManager]::SecurityProtocol = $protocols -bor [Net.SecurityProtocolType]::Tls12
      $request = [Net.HttpWebRequest]::Create("$releases/latest")
      $request.Method = 'HEAD'
      $request.AllowAutoRedirect = $false
      # A redirect may come as an exception that carries it.
      try { $response = $request.GetResponse() } catch [Net.WebException] { $response = $_.Exception.Response; if (-not $response) { throw "Could not reach $releases/latest: $($_.Exception.Message)" } }
      try { $location = [string]$response.Headers['Location'] } finally { $response.Close() }
    } finally {
      [Net.ServicePointManager]::SecurityProtocol = $protocols
    }
    if ($location -notmatch '/releases/tag/([A-Za-z0-9][A-Za-z0-9._-]*)$') { throw "$releases/latest names no release" }
    $build = $Matches[1]
  }
  # The build of the mk installed already, if any, as its --version says it: the same one is not installed again.
  $bin = (& $bun pm bin -g | Out-String).Trim()
  $had = ''
  $installedMk = Join-Path $bin 'mk.exe'
  if (Test-Path $installedMk) {
    $before = $env:MINEKUBE_NO_UPDATE_CHECK
    $env:MINEKUBE_NO_UPDATE_CHECK = '1'
    try {
      $said = & { $ErrorActionPreference = 'Continue'; & $installedMk --version 2>$null | Out-String }
      if ($said -match '\(build ([^)]+)\)') { $had = $Matches[1] }
    } catch {
      $had = ''
    } finally {
      $env:MINEKUBE_NO_UPDATE_CHECK = $before
    }
  }
  if ($had -and $had -eq $build) {
    if ($version -eq 'latest') { & $recordLatest $build; Write-Output "mk $build is already the latest." } else { Write-Output "mk $build is already installed." }
    return
  }

  $base = "$releases/download/$build"
  $url = "$base/minekube-cli.tgz"
  Write-Output "Installing mk from $url"
  New-Item -ItemType Directory -Force -Path $keep | Out-Null
  $sumsFile = Join-Path $keep 'SHA256SUMS.download'
  $download = Join-Path $keep 'minekube-cli.tgz.download'
  try {
    [Net.ServicePointManager]::SecurityProtocol = $protocols -bor [Net.SecurityProtocolType]::Tls12
    Invoke-WebRequest -UseBasicParsing -Uri "$base/SHA256SUMS" -OutFile $sumsFile
    Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $download
    $want = Get-Content $sumsFile | ForEach-Object { if ($_ -match '^([0-9a-fA-F]{64})  minekube-cli\.tgz$') { $Matches[1] } } | Select-Object -First 1
    if (-not $want) { throw "$base/SHA256SUMS has no minekube-cli.tgz" }
    # .NET's SHA-256, not Get-FileHash: Windows PowerShell started from PowerShell 7 (`powershell -c` in a pwsh window)
    # inherits pwsh's PSModulePath and cannot load the module that defines Get-FileHash.
    $sha256 = [Security.Cryptography.SHA256]::Create()
    $stream = [IO.File]::OpenRead($download)
    try { $got = -join ($sha256.ComputeHash($stream) | ForEach-Object { $_.ToString('x2') }) } finally { $stream.Dispose(); $sha256.Dispose() }
    if ($got -ne $want) { throw "$url does not match $base/SHA256SUMS, so it is not installed" }
    $tgz = Join-Path $keep 'minekube-cli.tgz'
    Move-Item -Force -Path $download -Destination $tgz
  } finally {
    [Net.ServicePointManager]::SecurityProtocol = $protocols
    Remove-Item -Force -ErrorAction SilentlyContinue -Path $sumsFile, $download
  }
  # As ./minekube-cli.tgz, the way Bun reads a tarball on any drive.
  Push-Location -LiteralPath $keep
  try {
    # Its output only when it fails.
    $log = & { $ErrorActionPreference = 'Continue'; & $bun add -g ./minekube-cli.tgz 2>&1 | ForEach-Object { "$_" } }
    if ($LASTEXITCODE -ne 0) {
      $log | Write-Output
      throw "bun add -g $tgz failed with exit code $LASTEXITCODE"
    }
  } finally {
    Pop-Location
  }
  if ($version -eq 'latest') { & $recordLatest $build }
  if ($had) {
    Write-Output "Updated mk from $had to $build."
    return
  }

  # On your user PATH for every new terminal, and in this one's for the rest of this run. Read and written in the
  # registry as it is: entries such as %USERPROFILE%\go\bin stay unexpanded, and the value stays the kind it is.
  $same = { param($entry) [Environment]::ExpandEnvironmentVariables($entry).TrimEnd('\') -eq $bin.TrimEnd('\') }
  $environment = (Get-Item -Path 'HKCU:').OpenSubKey('Environment', $true)
  try {
    $userPath = $environment.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    $entries = @($userPath -split ';' | Where-Object { $_ })
    if (-not ($entries | Where-Object { & $same $_ })) {
      $kind = if ($null -ne $environment.GetValue('Path')) { $environment.GetValueKind('Path') } else { [Microsoft.Win32.RegistryValueKind]::ExpandString }
      $environment.SetValue('Path', (($entries + $bin) -join ';'), $kind)
      # Windows tells the programs that start terminals, such as Explorer, as SetEnvironmentVariable would.
      if (-not ('Minekube.Installer' -as [Type])) {
        Add-Type -Namespace Minekube -Name Installer -MemberDefinition '[DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Auto)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);'
      }
      $result = [UIntPtr]::Zero
      [Minekube.Installer]::SendMessageTimeout([IntPtr]0xffff, 0x1a, [UIntPtr]::Zero, 'Environment', 2, 5000, [ref]$result) | Out-Null
    }
  } finally {
    $environment.Close()
  }
  $wasOnPath = [bool](($env:Path -split ';') | Where-Object { $_ -and (& $same $_) })
  if (-not $wasOnPath) { $env:Path = "$bin;$env:Path" }

  # Never failing the install: tab completion is a convenience. What it says, such as an execution policy that keeps
  # PowerShell from loading it, is worth reading.
  & {
    $ErrorActionPreference = 'Continue'
    & (Join-Path $bin 'mk.exe') completions install --shell powershell 2>&1 | ForEach-Object { Write-Output "$_" }
    if ($LASTEXITCODE -ne 0) { Write-Output 'Tab completion is not set up: run mk completions install --shell powershell to try again.' }
  }

  if ($wasOnPath -and -not $installedBun) {
    Write-Output "$done Run: mk login"
  } else {
    Write-Output "$done Open a new terminal, then run: mk login"
  }
} @args
