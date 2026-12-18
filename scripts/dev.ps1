#requires -Version 5.1
<#
.SYNOPSIS
    Start the RiftDesk dev loop: headless host in the background + Vite dev server in the foreground.

.DESCRIPTION
    Starts the Windows host in headless mode with a fixed dev PIN (default 246810) and
    then runs `npm run dev` in client/. The Vite dev server proxies /api and /ws to
    http://127.0.0.1:47800, so the host MUST listen on port 47800 for the proxy to work
    (this script warns if -Port is changed). Open the Vite URL it prints (usually
    http://localhost:5173) and pair with the PIN.

    The host is stopped automatically when the Vite dev server exits (Ctrl+C).
    Use -NoHost if you want to run the host yourself (e.g. the WinForms UI) on port 47800.

.PARAMETER Port
    Host port. Default 47800 (required by the Vite proxy). 0 = ephemeral, for tests only.

.PARAMETER Pin
    Fixed dev PIN passed to the headless host. Default 246810.

.PARAMETER NoHost
    Do not start a host; only run `npm run dev` in client/.

.PARAMETER UsePublished
    Start the host from dist/RiftDesk-Host-win-x64/RiftDesk.Host.exe instead of `dotnet run`.

.PARAMETER DataDir
    Host state/log directory for the dev session. Default <repo>/.riftdesk-data/dev.

.EXAMPLE
    pwsh -NoProfile -File scripts/dev.ps1
#>
[CmdletBinding()]
param(
    [int]$Port = 47800,
    [string]$Pin = '246810',
    [switch]$NoHost,
    [switch]$UsePublished,
    [string]$DataDir
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$RepoRoot  = Split-Path -Parent $PSScriptRoot
$ClientDir = Join-Path $RepoRoot 'client'
$HostProj  = Join-Path $RepoRoot 'host\RiftDesk.Host\RiftDesk.Host.csproj'
$Published = Join-Path $RepoRoot 'dist\RiftDesk-Host-win-x64\RiftDesk.Host.exe'

function Fail([string]$Message) {
    Write-Host "dev: $Message" -ForegroundColor Red
    exit 1
}

if (-not (Test-Path -LiteralPath (Join-Path $ClientDir 'package.json') -PathType Leaf)) {
    Fail 'client/package.json not found. The web client must exist before running the dev loop.'
}

if ([string]::IsNullOrWhiteSpace($DataDir)) {
    $DataDir = Join-Path $RepoRoot '.riftdesk-data\dev'
}
$DataDir = [System.IO.Path]::GetFullPath($DataDir)
New-Item -ItemType Directory -Path $DataDir -Force | Out-Null

$hostProc = $null
$readyFile = Join-Path $DataDir 'ready.json'

try {
    if (-not $NoHost) {
        if ($Port -ne 47800) {
            Write-Host 'dev: WARNING - Vite proxies /api and /ws to 127.0.0.1:47800; with -Port other than 47800 the browser will not reach the host through the dev server.' -ForegroundColor Yellow
        }
        if ($Pin -notmatch '^\d{6}$') { Fail "-Pin must be exactly 6 digits (got '$Pin')." }

        if ($UsePublished) {
            if (-not (Test-Path -LiteralPath $Published -PathType Leaf)) { Fail "Published host not found at '$Published'. Run scripts/build.ps1 first." }
            $exe = $Published
            $argList = @()
        }
        else {
            if (-not (Test-Path -LiteralPath $HostProj -PathType Leaf)) { Fail "Host project not found at '$HostProj'." }
            $exe = 'dotnet'
            $argList = @('run', '--project', $HostProj, '-c', 'Release', '--')
        }

        $webroot = Join-Path $RepoRoot 'client\dist'
        $argList += @('--headless', '--port', "$Port", '--bind', '127.0.0.1', '--pin', $Pin, '--data-dir', $DataDir, '--ready-file', $readyFile)
        if (Test-Path -LiteralPath (Join-Path $webroot 'index.html') -PathType Leaf) {
            $argList += @('--webroot', $webroot)
        }

        if (Test-Path -LiteralPath $readyFile) { Remove-Item -LiteralPath $readyFile -Force }

        # Quote arguments that contain spaces before handing them to Start-Process.
        $quoted = foreach ($a in $argList) { if ($a -match '\s') { '"' + ($a -replace '"', '\"') + '"' } else { $a } }
        Write-Host ("dev: starting headless host on 127.0.0.1:{0} with dev PIN {1}" -f $Port, $Pin) -ForegroundColor Cyan
        Write-Host ("dev: > {0} {1}" -f $exe, ($quoted -join ' ')) -ForegroundColor DarkGray
        $hostProc = Start-Process -FilePath $exe -ArgumentList $quoted -WorkingDirectory $RepoRoot -PassThru -WindowStyle Hidden

        $deadline = (Get-Date).AddSeconds(60)
        $ready = $false
        while ((Get-Date) -lt $deadline) {
            if (Test-Path -LiteralPath $readyFile) { $ready = $true; break }
            if ($hostProc.HasExited) { break }
            Start-Sleep -Milliseconds 250
        }
        if (-not $ready) {
            $state = if ($hostProc.HasExited) { "host exited with code $($hostProc.ExitCode)" } else { 'timed out waiting for ready.json' }
            Fail "Headless host did not become ready ($state). Is port $Port already in use?"
        }
        try {
            $info = Get-Content -LiteralPath $readyFile -Raw | ConvertFrom-Json
            Write-Host ("dev: host ready at {0}  (PIN {1})" -f $info.url, $info.pin) -ForegroundColor Green
        }
        catch {
            Write-Host "dev: host ready (could not parse $readyFile, continuing)" -ForegroundColor Yellow
        }
    }
    else {
        Write-Host 'dev: -NoHost set; start the host yourself on port 47800 (e.g. scripts/run-host.ps1).' -ForegroundColor Yellow
    }

    Write-Host 'dev: starting Vite dev server (Ctrl+C to stop both) ...' -ForegroundColor Cyan
    Push-Location $ClientDir
    try {
        & npm.cmd run dev
        $code = $LASTEXITCODE
    }
    finally {
        Pop-Location
    }
    if ($code -ne 0 -and $code -ne 130) { Write-Host "dev: npm run dev exited with code $code" -ForegroundColor Red }
    exit $code
}
finally {
    if ($hostProc -and -not $hostProc.HasExited) {
        Write-Host 'dev: stopping headless host ...' -ForegroundColor DarkGray
        try { Stop-Process -Id $hostProc.Id -Force -ErrorAction SilentlyContinue } catch { }
    }
}
