#requires -Version 5.1
<#
.SYNOPSIS
    Launch the RiftDesk Windows host for development / QA.

.DESCRIPTION
    Runs the host either from source (`dotnet run`, default) or from the published
    release folder (`-UsePublished` -> dist/RiftDesk-Host-win-x64/RiftDesk.Host.exe).

    UI mode (default) starts the WinForms host, which shows the rotating 6-digit PIN,
    primary LAN URL and the QR code. Headless mode (`-Headless`) is for QA/automation: it
    writes .riftdesk-data/ready.json with the bound URL and PIN and keeps running
    until Ctrl+C. In headless mode this script defaults to the dev PIN 246810 so the
    URL + PIN are known up front; omit `-Pin ''` to get a secure rotating PIN instead.

    The web client is served from client/dist (source run) or from the published
    wwwroot (published run), so build it first: `npm run build` in client/ or
    `.\scripts\build.ps1`.

.PARAMETER Headless
    Run without the WinForms UI (QA/automation). Writes <DataDir>/ready.json.

.PARAMETER UsePublished
    Run dist/RiftDesk-Host-win-x64/RiftDesk.Host.exe instead of `dotnet run`.

.PARAMETER Port
    Listening port. Default 47800. 0 = ephemeral (tests).

.PARAMETER Bind
    Bind address. Default 0.0.0.0 (all interfaces, reachable from the LAN).

.PARAMETER Pin
    Fixed 6-digit PIN (dev/QA only; never rotates or expires). Headless default: 246810.
    Pass `-Pin ''` (empty string) to let the host generate a rotating PIN.

.PARAMETER WebRoot
    Directory containing the built client (index.html). Defaults to client/dist for a
    source run and dist/RiftDesk-Host-win-x64/wwwroot for -UsePublished.

.PARAMETER DataDir
    State/log directory. Default <repo>/.riftdesk-data.

.PARAMETER Fps / Quality / Display
    Stream settings passed through to the host (defaults 60 / 60 / 0).

.PARAMETER NoInput
    Start with remote keyboard & mouse input disabled.

.PARAMETER NoAudio
    Disable system audio sharing (WASAPI loopback).

.PARAMETER NoClipboard
    Disable on-demand clipboard text exchange with clients.

.PARAMETER Tailscale
    Headless: enable native Tailscale Serve integration (UI mode enables it automatically).

.PARAMETER NoTailscale
    Disable native Tailscale Serve integration.

.PARAMETER TlsCert / TlsPassword
    Path to a PFX certificate (+ optional password) to serve HTTPS/WSS.

.PARAMETER OpenBrowser
    Headless only: open the web client URL in the default browser once the host is ready.

.EXAMPLE
    pwsh -NoProfile -File scripts/run-host.ps1

.EXAMPLE
    pwsh -NoProfile -File scripts/run-host.ps1 -Headless

.EXAMPLE
    pwsh -NoProfile -File scripts/run-host.ps1 -UsePublished -Headless -Port 47800 -Pin 246810
#>
[CmdletBinding()]
param(
    [switch]$Headless,
    [switch]$UsePublished,
    [int]$Port = 47800,
    [string]$Bind = '0.0.0.0',
    [string]$Pin,
    [string]$WebRoot,
    [string]$DataDir,
    [int]$Fps = 60,
    [int]$Quality = 60,
    [int]$Display = 0,
    [switch]$NoInput,
    [switch]$NoAudio,
    [switch]$NoClipboard,
    [switch]$Tailscale,
    [switch]$NoTailscale,
    [string]$TlsCert,
    [string]$TlsPassword,
    [switch]$OpenBrowser
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$RepoRoot   = Split-Path -Parent $PSScriptRoot
$HostProj   = Join-Path $RepoRoot 'host\RiftDesk.Host\RiftDesk.Host.csproj'
$Published  = Join-Path $RepoRoot 'dist\RiftDesk-Host-win-x64\RiftDesk.Host.exe'
$PublishedWwwroot = Join-Path $RepoRoot 'dist\RiftDesk-Host-win-x64\wwwroot'

function Fail([string]$Message) {
    Write-Host "run-host: $Message" -ForegroundColor Red
    exit 1
}

if ($Port -lt 0 -or $Port -gt 65535) { Fail "Invalid -Port '$Port' (expected 0-65535)." }
if ($Fps -lt 2 -or $Fps -gt 60)       { Fail "Invalid -Fps '$Fps' (host accepts 2-60)." }
if ($Quality -lt 20 -or $Quality -gt 95) { Fail "Invalid -Quality '$Quality' (host accepts 20-95)." }

if ([string]::IsNullOrWhiteSpace($DataDir)) {
    $DataDir = Join-Path $RepoRoot '.riftdesk-data'
}
$DataDir = [System.IO.Path]::GetFullPath($DataDir)
New-Item -ItemType Directory -Path $DataDir -Force | Out-Null

if ([string]::IsNullOrWhiteSpace($WebRoot)) {
    $WebRoot = if ($UsePublished) { $PublishedWwwroot } else { Join-Path $RepoRoot 'client\dist' }
}
$WebRoot = [System.IO.Path]::GetFullPath($WebRoot)
if (-not (Test-Path -LiteralPath (Join-Path $WebRoot 'index.html') -PathType Leaf)) {
    $hint = if ($UsePublished) { 'Run `.\scripts\build.ps1` first.' } else { 'Run `npm run build` in client/ (or `.\scripts\build.ps1`) first.' }
    Fail "Web root '$WebRoot' has no index.html. $hint"
}

# ---------------------------------------------------------------- build the host command
$hostArgs = [System.Collections.Generic.List[string]]::new()
if ($Headless) { $hostArgs.Add('--headless') }
$hostArgs.AddRange([string[]]@('--port', "$Port", '--bind', $Bind, '--webroot', $WebRoot, '--data-dir', $DataDir))
$hostArgs.AddRange([string[]]@('--fps', "$Fps", '--quality', "$Quality", '--display', "$Display"))
if ($NoInput) { $hostArgs.Add('--no-input') }
if ($NoAudio) { $hostArgs.Add('--no-audio') }
if ($NoClipboard) { $hostArgs.Add('--no-clipboard') }
if ($Tailscale -and $Headless) { $hostArgs.Add('--tailscale') }
if ($NoTailscale) { $hostArgs.Add('--no-tailscale') }
if (-not [string]::IsNullOrWhiteSpace($TlsCert)) {
    $tlsFull = [System.IO.Path]::GetFullPath($TlsCert)
    if (-not (Test-Path -LiteralPath $tlsFull -PathType Leaf)) { Fail "TLS certificate not found: $tlsFull" }
    $hostArgs.AddRange([string[]]@('--tls-cert', $tlsFull))
    if (-not [string]::IsNullOrWhiteSpace($TlsPassword)) { $hostArgs.AddRange([string[]]@('--tls-password', $TlsPassword)) }
}

if ($UsePublished) {
    if (-not (Test-Path -LiteralPath $Published -PathType Leaf)) {
        Fail "Published host not found at '$Published'. Run `.\scripts\build.ps1` first."
    }
    $Exe = $Published
    $prefixArgs = @()
}
else {
    if (-not (Test-Path -LiteralPath $HostProj -PathType Leaf)) {
        Fail "Host project not found at '$HostProj'."
    }
    $Exe = 'dotnet'
    $prefixArgs = @('run', '--project', $HostProj, '-c', 'Release', '--')
}

$readyFile = Join-Path $DataDir 'ready.json'
$effectivePin = $Pin

if ($Headless) {
    if (-not $PSBoundParameters.ContainsKey('Pin')) {
        # Dev/QA default so the URL + PIN are predictable; pass -Pin '' for a rotating PIN.
        $effectivePin = '246810'
    }
    if (-not [string]::IsNullOrEmpty($effectivePin)) {
        if ($effectivePin -notmatch '^\d{6}$') { Fail "-Pin must be exactly 6 digits (got '$effectivePin')." }
        $hostArgs.AddRange([string[]]@('--pin', $effectivePin))
    }
    $hostArgs.AddRange([string[]]@('--ready-file', $readyFile))
    if (Test-Path -LiteralPath $readyFile) { Remove-Item -LiteralPath $readyFile -Force }
}
elseif ($PSBoundParameters.ContainsKey('Pin') -and -not [string]::IsNullOrEmpty($Pin)) {
    if ($Pin -notmatch '^\d{6}$') { Fail "-Pin must be exactly 6 digits (got '$Pin')." }
    Write-Host 'WARNING: fixed PIN supplied in UI mode - dev/QA only, it never rotates.' -ForegroundColor Yellow
    $hostArgs.AddRange([string[]]@('--pin', $Pin))
}

$scheme = if (-not [string]::IsNullOrWhiteSpace($TlsCert)) { 'https' } else { 'http' }
$displayHost = if ($Bind -eq '0.0.0.0' -or $Bind -eq '::') { 'localhost' } else { $Bind }

# ---------------------------------------------------------------- launch
if ($Headless) {
    $urlHint = if ($Port -eq 0) { "${scheme}://localhost:<ephemeral port> (see ready file)" } else { "${scheme}://${displayHost}:${Port}" }
    Write-Host ''
    Write-Host 'RiftDesk host - headless (dev/QA)' -ForegroundColor Cyan
    Write-Host ("  URL        : {0}" -f $urlHint)
    if ($scheme -eq 'https') { Write-Host ("  LAN URL    : {0}://<this-pc-ip>:{1}  (self-signed PFX: accept the certificate warning in the browser)" -f $scheme, $Port) }
    else { Write-Host ("  LAN URL    : http://<this-pc-ip>:{0}   (phone/PC browser on the same network)" -f $Port) }
    if (-not [string]::IsNullOrEmpty($effectivePin)) {
        Write-Host ("  PIN        : {0}   (fixed dev PIN - never rotates)" -f $effectivePin) -ForegroundColor Yellow
    }
    else {
        Write-Host '  PIN        : rotating 6-digit PIN - read it from ready.json (or console when the exe runs without --ready-file)'
    }
    Write-Host ("  Web root   : {0}" -f $WebRoot)
    Write-Host ("  Data dir   : {0}" -f $DataDir)
    Write-Host ("  Ready file : {0}" -f $readyFile)
    Write-Host ("  Command    : {0} {1}" -f $Exe, (($prefixArgs + $hostArgs) -join ' ')) -ForegroundColor DarkGray
    Write-Host '  Press Ctrl+C to stop the host.' -ForegroundColor DarkGray

    if ($OpenBrowser) {
        # Detached helper: wait for the ready file, then open the bound URL.
        # powershell.exe (Windows PowerShell 5.1) is present on every supported Windows PC.
        $readyFileForHelper = $readyFile.Replace("'", "''")
        $helper = @"
`$deadline = (Get-Date).AddSeconds(40)
while ((Get-Date) -lt `$deadline) {
    if (Test-Path -LiteralPath '$readyFileForHelper') {
        try {
            `$r = Get-Content -LiteralPath '$readyFileForHelper' -Raw | ConvertFrom-Json
            if (`$r.url) { Start-Process `$r.url }
        } catch { }
        break
    }
    Start-Sleep -Milliseconds 300
}
"@
        Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-WindowStyle', 'Hidden', '-Command', $helper) -WindowStyle Hidden | Out-Null
    }
}

Write-Host ''
Push-Location $RepoRoot
try {
    & $Exe @prefixArgs @hostArgs
    $code = $LASTEXITCODE
}
finally {
    Pop-Location
}

if ($code -ne 0 -and $code -ne 130 -and $code -ne -1073741510) {
    Write-Host "run-host: host exited with code $code" -ForegroundColor Red
    exit $code
}
Write-Host 'run-host: host stopped.' -ForegroundColor DarkGray
exit 0
