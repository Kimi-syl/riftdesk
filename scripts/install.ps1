#requires -Version 5.1
<#
.SYNOPSIS
    Installs RiftDesk into %LOCALAPPDATA%\Programs\RiftDesk with a Start Menu shortcut.

.DESCRIPTION
    Copies the published portable build (dist\RiftDesk-Host-win-x64) into a per-user install folder,
    creates a Start Menu shortcut (and optionally a Desktop shortcut), and can optionally:
      - enable Start with Windows (HKCU Run value "RiftDesk"),
      - add a Windows Firewall inbound rule for TCP 47800 on Private networks (requires an elevated shell),
      - launch RiftDesk when done.

    Paired-device state lives in %LOCALAPPDATA%\RiftDesk (separate from the install folder), so updating
    or reinstalling keeps your paired devices. No service or driver is installed.

.PARAMETER InstallDir
    Target folder. Default: %LOCALAPPDATA%\Programs\RiftDesk

.PARAMETER DesktopShortcut
    Also create a Desktop shortcut.

.PARAMETER StartWithWindows
    Register RiftDesk to start when you sign in (you can toggle this later from the tray menu).

.PARAMETER FirewallRule
    Add an inbound firewall rule for TCP 47800 on Private networks. Needs an Administrator shell.

.PARAMETER Launch
    Start RiftDesk after installing.

.PARAMETER NoBuild
    Fail instead of running scripts\build.ps1 when the published build is missing.

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1 -Launch

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1 -DesktopShortcut -StartWithWindows -Launch
#>
[CmdletBinding()]
param(
    [string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'Programs\RiftDesk'),
    [switch]$DesktopShortcut,
    [switch]$StartWithWindows,
    [switch]$FirewallRule,
    [switch]$Launch,
    [switch]$NoBuild
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$RepoRoot = Split-Path -Parent $PSScriptRoot
$DistDir  = Join-Path $RepoRoot 'dist\RiftDesk-Host-win-x64'
$DistExe  = Join-Path $DistDir 'RiftDesk.Host.exe'

function Write-Step([string]$Message) {
    Write-Host ''
    Write-Host "=== $Message ===" -ForegroundColor Cyan
}

if (-not (Test-Path -LiteralPath $DistExe)) {
    if ($NoBuild) {
        throw "Published build not found at $DistExe. Run scripts\build.ps1 first (or omit -NoBuild)."
    }
    Write-Step 'Building the RiftDesk release'
    & (Join-Path $PSScriptRoot 'build.ps1')
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $DistExe)) { throw 'Build failed; cannot install.' }
}

$InstallDir = [System.IO.Path]::GetFullPath($InstallDir)
$TargetExe  = Join-Path $InstallDir 'RiftDesk.Host.exe'

if (Test-Path -LiteralPath $TargetExe) {
    $running = @(Get-Process -Name 'RiftDesk.Host' -ErrorAction SilentlyContinue | Where-Object { $_.Path -and ($_.Path -ieq $TargetExe) })
    if ($running.Count -gt 0) {
        throw "RiftDesk is running from $InstallDir. Exit it from the system tray (Exit RiftDesk), then run the installer again."
    }
    Write-Step "Updating existing install in $InstallDir"
} else {
    Write-Step "Installing to $InstallDir"
}
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
Copy-Item -Path (Join-Path $DistDir '*') -Destination $InstallDir -Recurse -Force

function New-Shortcut {
    param([string]$LinkPath, [string]$TargetPath)
    $shell = New-Object -ComObject WScript.Shell
    $shortcut = $shell.CreateShortcut($LinkPath)
    $shortcut.TargetPath = $TargetPath
    $shortcut.WorkingDirectory = Split-Path -Parent $TargetPath
    $shortcut.IconLocation = "$TargetPath,0"
    $shortcut.Description = 'RiftDesk - remote play for your PC'
    $shortcut.Save()
}

$startMenuShortcut = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\RiftDesk.lnk'
New-Shortcut -LinkPath $startMenuShortcut -TargetPath $TargetExe
Write-Host "Start Menu shortcut: $startMenuShortcut"

if ($DesktopShortcut) {
    $desktopShortcut = Join-Path ([Environment]::GetFolderPath('Desktop')) 'RiftDesk.lnk'
    New-Shortcut -LinkPath $desktopShortcut -TargetPath $TargetExe
    Write-Host "Desktop shortcut:    $desktopShortcut"
}

if ($StartWithWindows) {
    Set-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name 'RiftDesk' -Value ('"' + $TargetExe + '"')
    Write-Host 'Start with Windows:  enabled'
} else {
    Write-Host 'Start with Windows:  not changed (toggle it from the tray menu: Start with Windows)'
}

if ($FirewallRule) {
    $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
        [Security.Principal.WindowsBuiltInRole]::Administrator)
    if (-not $isAdmin) {
        Write-Host 'Firewall rule:       skipped - run the installer from an Administrator PowerShell to add it.' -ForegroundColor Yellow
    } else {
        $existing = Get-NetFirewallRule -DisplayName 'RiftDesk Host TCP 47800' -ErrorAction SilentlyContinue
        if (-not $existing) {
            New-NetFirewallRule -DisplayName 'RiftDesk Host TCP 47800' -Direction Inbound -Action Allow -Protocol TCP -LocalPort 47800 -Profile Private | Out-Null
        }
        Write-Host 'Firewall rule:       RiftDesk Host TCP 47800 (Private networks)'
    }
} else {
    Write-Host 'Firewall rule:       not added (Windows prompts on first launch; see docs/DEPLOY.md)'
}

Write-Host ''
Write-Host "Installed: $TargetExe" -ForegroundColor Green
if ($Launch) {
    Start-Process -FilePath $TargetExe
    Write-Host 'RiftDesk is starting - look for it in the system tray.'
} else {
    Write-Host "Start it from the Start Menu shortcut, or run: `"$TargetExe`""
}
Write-Host 'Paired devices are kept in %LOCALAPPDATA%\RiftDesk\state.json (not in the install folder).'
