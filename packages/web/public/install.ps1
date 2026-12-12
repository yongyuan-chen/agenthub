# AgentHub node installer for Windows. The whole "add a machine" flow is:
#   irm https://<your-domain>/i | iex
# then open the printed link, log in and click 连接. The site fills in
# __AGENTHUB_ORIGIN__ when serving this file; $env:USER_TOKEN / TEAM_ID /
# NODE_ID remain available for unattended installs and repair.
# Missing Node.js, Git, and Claude Code are installed into the current user's
# profile automatically. Administrator privileges and a package manager are not
# required. Relay credentials still come from the owning user's AgentHub settings.

# `irm | iex` runs a script in the caller's own scope, so without this block
# the preferences and helper functions below would stay behind in the
# user's console after the install — and a later typo there would abort
# under 'Stop'. The child scope is what lets the board's command be the
# plain `irm | iex` instead of carrying its own scriptblock wrapper. (Body
# left unindented to keep it readable in diffs.)
& {
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

# Windows PowerShell 5.1 on older Windows images may otherwise negotiate TLS 1.0.
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

function Log([string]$Message) {
  Write-Host "[install] $Message" -ForegroundColor Cyan
}

function Fail([string]$Message) {
  throw "[install] ERROR: $Message"
}

# Invoke-WebRequest's -TimeoutSec only covers waiting for the response to
# start: once bytes trickle in it never gives up, and with progress output off
# the console just sits there. Found live — nodejs.org served a Node ZIP to a
# machine in China at ~3 KB/s and the install hung for half an hour on
# "downloading ...". So this streams the file itself: it reports progress,
# gives up when nothing arrives for $StallSec, and — when the caller has
# another source to try — when it is slower than $MinBytesPerSec.
function Download-File([string]$Uri, [string]$OutFile, [int]$MinBytesPerSec = 0, [int]$StallSec = 30) {
  Log "downloading $Uri"
  $Request = [System.Net.HttpWebRequest]::Create($Uri)
  $Request.UserAgent = 'AgentHub-Installer/1.0'
  $Request.Timeout = $StallSec * 1000
  $Request.ReadWriteTimeout = $StallSec * 1000
  $Response = $Request.GetResponse()
  try {
    $Total = $Response.ContentLength
    $In = $Response.GetResponseStream()
    $Out = [System.IO.File]::Create($OutFile)
    try {
      $Buffer = New-Object byte[] 65536
      $Done = 0
      $NextReport = 10MB
      $Clock = [System.Diagnostics.Stopwatch]::StartNew()
      while (($Read = $In.Read($Buffer, 0, $Buffer.Length)) -gt 0) {
        $Out.Write($Buffer, 0, $Read)
        $Done += $Read
        $Seconds = $Clock.Elapsed.TotalSeconds
        if ($MinBytesPerSec -gt 0 -and $Seconds -gt 15 -and $Done / $Seconds -lt $MinBytesPerSec) {
          Fail ("too slow ({0:N0} KB/s) from $Uri" -f ($Done / $Seconds / 1KB))
        }
        if ($Done -ge $NextReport) {
          $Of = if ($Total -gt 0) { ' / {0:N0} MB' -f ($Total / 1MB) } else { '' }
          Log ('  {0:N0} MB{1} ({2:N1} MB/s)' -f ($Done / 1MB), $Of, ($Done / 1MB / [Math]::Max($Seconds, 0.001)))
          $NextReport += 10MB
        }
      }
    } finally {
      $Out.Dispose()
      $In.Dispose()
    }
  } finally {
    $Response.Dispose()
  }
  if (-not (Test-Path $OutFile) -or (Get-Item $OutFile).Length -eq 0) {
    Fail "download returned an empty file: $Uri"
  }
}

# Expand-Archive is a module function, so it ignores this script's
# $ProgressPreference and draws a progress bar per file — which makes it many
# times slower on Windows PowerShell 5.1, and throws outright in a console
# that can't draw one (e.g. over ssh). The .NET call does the same job.
function Expand-Zip([string]$Path, [string]$Destination) {
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [System.IO.Compression.ZipFile]::ExtractToDirectory($Path, $Destination)
}

function Assert-Sha256([string]$Path, [string]$Expected) {
  $Actual = (Get-FileHash -Path $Path -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($Actual -ne $Expected.ToLowerInvariant()) {
    Fail "SHA-256 verification failed for $Path"
  }
}

function Add-PathDirectory([string]$Directory) {
  if (-not $Directory) { return }
  $Directory = [System.IO.Path]::GetFullPath($Directory).TrimEnd('\')
  $CurrentParts = @($env:Path -split ';' | Where-Object { $_ })
  if (-not ($CurrentParts | Where-Object { $_.TrimEnd('\') -ieq $Directory })) {
    $env:Path = "$Directory;$env:Path"
  }

  try {
    if ($env:AGENTHUB_NO_PERSIST_PATH -eq '1') { return }
    $UserPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    $UserParts = @($UserPath -split ';' | Where-Object { $_ })
    if (-not ($UserParts | Where-Object { $_.TrimEnd('\') -ieq $Directory })) {
      $NewUserPath = if ($UserPath) { "$Directory;$UserPath" } else { $Directory }
      [Environment]::SetEnvironmentVariable('Path', $NewUserPath, 'User')
    }
  } catch {
    Write-Warning "Could not persist '$Directory' in the user PATH. AgentHub will still use it through its scheduled-task wrapper."
  }
}

function Find-Application([string[]]$Names) {
  foreach ($Name in $Names) {
    $Command = Get-Command $Name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($Command) { return $Command.Source }
  }
  return $null
}

function Get-WindowsArchitecture {
  $Architecture = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
  switch ($Architecture.ToUpperInvariant()) {
    'AMD64' { return 'x64' }
    'ARM64' { return 'arm64' }
    default { Fail "unsupported Windows architecture '$Architecture' (x64 or ARM64 required)" }
  }
}

function Test-NodeVersion([string]$NodePath) {
  if (-not $NodePath -or -not (Test-Path $NodePath)) { return $false }
  try {
    & $NodePath -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=5)?0:1)" 2>$null
    return $LASTEXITCODE -eq 0
  } catch {
    return $false
  }
}

function Install-PortableNode([string]$Architecture, [string]$NodeDirectory) {
  Log 'Node.js >= 22.5 not found; installing the official portable Node.js v22 runtime (no administrator privileges required)...'
  $ChecksumUri = 'https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt'
  $ChecksumText = (Invoke-WebRequest -UseBasicParsing -Uri $ChecksumUri -TimeoutSec 60).Content
  $AssetPattern = "^([a-f0-9]{64})\s+(node-v22\.[0-9.]+-win-$Architecture\.zip)\s*$"
  $AssetLine = @($ChecksumText -split "`n" | Where-Object { $_.Trim() -match $AssetPattern } | Select-Object -First 1)
  if (-not $AssetLine) { Fail "could not find a win-$Architecture Node.js v22 ZIP in $ChecksumUri" }
  $Match = [regex]::Match($AssetLine[0].Trim(), $AssetPattern)
  $ExpectedHash = $Match.Groups[1].Value
  $FileName = $Match.Groups[2].Value
  $Version = [regex]::Match($FileName, '^node-(v[0-9.]+)-').Groups[1].Value
  $ZipPath = Join-Path $env:TEMP "agenthub-$([guid]::NewGuid())-$FileName"
  $StagePath = Join-Path $env:TEMP "agenthub-node-$([guid]::NewGuid())"

  try {
    # The mirror first, checked against the official SHASUMS above: nodejs.org
    # can crawl in mainland China (seen at ~3 KB/s), npmmirror serves the same
    # file in seconds. Anything slower than 200 KB/s moves on to nodejs.org.
    try {
      Download-File "https://registry.npmmirror.com/-/binary/node/$Version/$FileName" $ZipPath 200KB
      Assert-Sha256 $ZipPath $ExpectedHash
    } catch {
      Write-Warning "Node.js mirror download failed or did not match the official SHA-256; retrying from nodejs.org: $($_.Exception.Message)"
      Remove-Item -Force $ZipPath -ErrorAction SilentlyContinue
      Download-File "https://nodejs.org/dist/latest-v22.x/$FileName" $ZipPath
      Assert-Sha256 $ZipPath $ExpectedHash
    }
    New-Item -ItemType Directory -Force -Path $StagePath | Out-Null
    Expand-Zip $ZipPath $StagePath
    $Extracted = Get-ChildItem -Path $StagePath -Directory | Select-Object -First 1
    if (-not $Extracted -or -not (Test-Path (Join-Path $Extracted.FullName 'node.exe'))) {
      Fail 'downloaded Node.js ZIP did not contain node.exe'
    }
    Remove-Item -Recurse -Force $NodeDirectory -ErrorAction SilentlyContinue
    New-Item -ItemType Directory -Force -Path (Split-Path $NodeDirectory -Parent) | Out-Null
    Move-Item -Path $Extracted.FullName -Destination $NodeDirectory
  } finally {
    Remove-Item -Force $ZipPath -ErrorAction SilentlyContinue
    Remove-Item -Recurse -Force $StagePath -ErrorAction SilentlyContinue
  }

  $InstalledNode = Join-Path $NodeDirectory 'node.exe'
  if (-not (Test-NodeVersion $InstalledNode)) { Fail 'portable Node.js installation did not produce Node.js >= 22.5' }
  Add-PathDirectory $NodeDirectory
  Log "installed Node.js $(& $InstalledNode --version) into $NodeDirectory"
  return $InstalledNode
}

function Install-PortableGit([string]$Architecture, [string]$GitDirectory) {
  Log 'Git not found; installing the official MinGit runtime (no administrator privileges required)...'
  $Headers = @{
    'User-Agent' = 'AgentHub-Installer/1.0'
    'Accept' = 'application/vnd.github+json'
    'X-GitHub-Api-Version' = '2022-11-28'
  }
  try {
    $Release = Invoke-RestMethod -Uri 'https://api.github.com/repos/git-for-windows/git/releases/latest' -Headers $Headers
  } catch {
    Fail "could not query the latest Git for Windows release: $($_.Exception.Message)"
  }
  $Suffix = if ($Architecture -eq 'arm64') { '-arm64.zip' } else { '-64-bit.zip' }
  $Asset = $Release.assets | Where-Object {
    $_.name -like "MinGit-*$Suffix" -and $_.name -notlike '*-busybox-*'
  } | Select-Object -First 1
  if (-not $Asset) { Fail "latest Git for Windows release has no MinGit $Architecture ZIP" }
  if (-not $Asset.digest -or $Asset.digest -notmatch '^sha256:([a-f0-9]{64})$') {
    Fail "GitHub did not publish a SHA-256 digest for $($Asset.name)"
  }

  $ExpectedHash = $Matches[1]
  $ZipPath = Join-Path $env:TEMP "agenthub-$([guid]::NewGuid())-$($Asset.name)"
  $MirrorUri = "https://registry.npmmirror.com/-/binary/git-for-windows/$($Release.tag_name)/$($Asset.name)"
  try {
    try {
      Download-File $MirrorUri $ZipPath 200KB
      Assert-Sha256 $ZipPath $ExpectedHash
    } catch {
      Write-Warning "MinGit mirror download failed or did not match the official SHA-256; retrying from GitHub: $($_.Exception.Message)"
      Remove-Item -Force $ZipPath -ErrorAction SilentlyContinue
      Download-File $Asset.browser_download_url $ZipPath
      Assert-Sha256 $ZipPath $ExpectedHash
    }
    Remove-Item -Recurse -Force $GitDirectory -ErrorAction SilentlyContinue
    New-Item -ItemType Directory -Force -Path $GitDirectory | Out-Null
    Expand-Zip $ZipPath $GitDirectory
  } finally {
    Remove-Item -Force $ZipPath -ErrorAction SilentlyContinue
  }

  $InstalledGit = Join-Path $GitDirectory 'cmd\git.exe'
  if (-not (Test-Path $InstalledGit)) { Fail 'MinGit installation did not produce cmd\git.exe' }
  Add-PathDirectory (Split-Path $InstalledGit -Parent)
  Log "installed Git $(& $InstalledGit --version) into $GitDirectory"
  return $InstalledGit
}

function Install-ClaudeCode {
  Log 'Claude Code CLI not found; installing the official npm package into the current user profile...'
  $NpmBin = Find-Application @('npm.cmd')
  if (-not $NpmBin) { Fail 'npm.cmd was not found alongside Node.js' }
  $ClaudePrefix = Join-Path $env:USERPROFILE '.agenthub\runtime\claude'
  New-Item -ItemType Directory -Force -Path $ClaudePrefix | Out-Null
  $CommonArgs = @(
    'install', '-g', '@anthropic-ai/claude-code@latest',
    '--prefix', $ClaudePrefix,
    '--no-audit', '--no-fund',
    '--fetch-timeout=120000', '--fetch-retries=1',
    '--fetch-retry-mintimeout=1000', '--fetch-retry-maxtimeout=5000'
  )

  # npmmirror first, same order as Node and Git above: from mainland China the
  # official registry can take its full fetch timeout to fail, and the mirror
  # keeps @latest in sync within minutes.
  Log 'downloading Claude Code through npmmirror...'
  & $NpmBin @CommonArgs '--registry=https://registry.npmmirror.com'
  if ($LASTEXITCODE -ne 0) {
    Write-Warning "npmmirror install failed with code $LASTEXITCODE; retrying from the npm official registry"
    Remove-Item -Recurse -Force (Join-Path $ClaudePrefix 'node_modules') -ErrorAction SilentlyContinue
    & $NpmBin @CommonArgs '--registry=https://registry.npmjs.org'
    if ($LASTEXITCODE -ne 0) { Fail "Claude Code npm installation failed with code $LASTEXITCODE on both registries" }
  }

  Add-PathDirectory $ClaudePrefix
  $InstalledClaude = Join-Path $ClaudePrefix 'claude.cmd'
  if (-not (Test-Path $InstalledClaude)) { Fail 'Claude Code npm installation completed but claude.cmd was not created' }
  Log "installed Claude Code $(& $InstalledClaude --version)"
  return $InstalledClaude
}

Log 'AgentHub Windows node installer starting...'
if (-not $env:APP_URL) { $env:APP_URL = '__AGENTHUB_ORIGIN__' }
if ($env:APP_URL -notmatch '^https?://') { Fail 'set $env:APP_URL (e.g. https://agenthub.win)' }

$Architecture = Get-WindowsArchitecture
$RuntimeRoot = Join-Path $env:USERPROFILE '.agenthub\runtime'
$NodeDirectory = Join-Path $RuntimeRoot 'node'
$GitDirectory = Join-Path $RuntimeRoot 'git'

$NodeBin = Find-Application @('node.exe')
if (-not (Test-NodeVersion $NodeBin)) {
  $NodeBin = Install-PortableNode $Architecture $NodeDirectory
} else {
  Log "using existing Node.js $(& $NodeBin --version)"
}

$GitBin = Find-Application @('git.exe')
if (-not $GitBin) {
  $GitBin = Install-PortableGit $Architecture $GitDirectory
} else {
  Log "using existing $(& $GitBin --version)"
}

$ClaudeBin = Find-Application @('claude.exe', 'claude.cmd')
if (-not $ClaudeBin) {
  $ClaudeBin = Install-ClaudeCode
} else {
  Log "using existing Claude Code $(& $ClaudeBin --version)"
}

# Used only by automated cold-start verification. It deliberately returns after
# bootstrapping dependencies, before enrollment or scheduled-task changes.
if ($env:AGENTHUB_BOOTSTRAP_ONLY -eq '1') {
  Log 'dependency bootstrap completed successfully'
  return
}

$Dest = Join-Path $env:USERPROFILE 'agenthub-src'
$Tarball = Join-Path $env:TEMP "agenthub-node-$([guid]::NewGuid()).tar.gz"
Log "downloading AgentHub node package into $Dest ..."
try {
  Remove-Item -Recurse -Force $Dest -ErrorAction SilentlyContinue
  New-Item -ItemType Directory -Force -Path $Dest | Out-Null
  Download-File "$env:APP_URL/agenthub-node.tar.gz" $Tarball
  $TarBin = Find-Application @('tar.exe')
  if (-not $TarBin) {
    $MinGitTar = Join-Path $GitDirectory 'usr\bin\tar.exe'
    if (Test-Path $MinGitTar) { $TarBin = $MinGitTar }
  }
  if (-not $TarBin) { Fail 'tar.exe is unavailable even after Git installation' }
  & $TarBin -xzf $Tarball -C $Dest
  if ($LASTEXITCODE -ne 0) { Fail "AgentHub package extraction failed with code $LASTEXITCODE" }
} finally {
  Remove-Item -Force $Tarball -ErrorAction SilentlyContinue
}

Log 'enrolling node and installing scheduled task...'
Set-Location $Dest
$WindowsPowerShell = Find-Application @('powershell.exe')
& $WindowsPowerShell -NoProfile -ExecutionPolicy Bypass -File 'deploy\setup-node.ps1' $env:NODE_ID
if ($LASTEXITCODE -ne 0) { Fail "setup-node.ps1 exited with code $LASTEXITCODE" }
Log 'AgentHub node installation completed successfully.'
Write-Host ''
if (Get-Command claude -ErrorAction SilentlyContinue) {
  Log 'Claude Code 已就绪，直接输入 claude 即可 / Claude Code is ready - just type: claude'
} else {
  Log '新开一个 PowerShell 窗口后输入 claude / Open a new PowerShell window, then type: claude'
}
Write-Host @'

  - 在 AgentHub 里选「中转站档案」：用你在 AgentHub 设置里配置的 API 跑 Claude Code，本机无需再配。
    In AgentHub, pick a relay profile (中转站档案) to run Claude Code with the API configured in AgentHub - nothing to set up here.
  - 本机也能自己用：输入 claude，用官方账号登录（/login），或自行配置别的 API。
    You can also use it yourself on this machine: run claude and log in with your Claude account (/login), or configure another API.
  - 本机配好后，在 AgentHub 里选「账号直连」，对话就会用这台机器自己的登录 / API 配置。
    Once that's set up, choose 账号直连 (direct account) in AgentHub to use this machine's own login / API config.

'@
}
