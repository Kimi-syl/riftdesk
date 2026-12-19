#requires -Version 5.1
<#
.SYNOPSIS
    RiftDesk one-command release build (Windows host + web client).

.DESCRIPTION
    Idempotent end-to-end build:
      1. npm install + npm run build in client/        -> client/dist
      2. npm test in client/                           (Vitest)
      3. dotnet test host/RiftDesk.sln -c Release
      4. dotnet publish host/RiftDesk.Host -c Release -r win-x64 --self-contained true
         -p:PublishSingleFile=true (+ IncludeNativeLibrariesForSelfExtract) -> dist/RiftDesk-Host-win-x64/
      5. copy client/dist into dist/RiftDesk-Host-win-x64/wwwroot
      6. zip the folder -> dist/RiftDesk-Host-win-x64.zip

    Every native step is checked; the script stops with a red "BUILD FAILED" line and a
    non-zero exit code on the first failure. Re-running it is safe: node_modules is reused,
    the publish folder is recreated, and the zip is replaced.

.PARAMETER SkipTests
    Skip the client (Vitest) and host (dotnet test) test steps. Not for releases.

.PARAMETER SkipClientInstall
    Skip `npm install` in client/ (use when node_modules is already in sync).

.PARAMETER NoZip
    Skip creating dist/RiftDesk-Host-win-x64.zip.

.EXAMPLE
    pwsh -NoProfile -File scripts/build.ps1

.EXAMPLE
    pwsh -NoProfile -File scripts/build.ps1 -SkipTests      # fast packaging iteration
#>
[CmdletBinding()]
param(
    [switch]$SkipTests,
    [switch]$SkipClientInstall,
    [switch]$NoZip
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$RepoRoot    = Split-Path -Parent $PSScriptRoot
$ClientDir   = Join-Path $RepoRoot 'client'
$ClientDist  = Join-Path $ClientDir  'dist'
$HostSln     = Join-Path $RepoRoot 'host\RiftDesk.sln'
$HostProj    = Join-Path $RepoRoot 'host\RiftDesk.Host\RiftDesk.Host.csproj'
$DistRoot    = Join-Path $RepoRoot 'dist'
$PublishDir  = Join-Path $DistRoot  'RiftDesk-Host-win-x64'
$ZipPath     = Join-Path $DistRoot  'RiftDesk-Host-win-x64.zip'
$Stopwatch   = [System.Diagnostics.Stopwatch]::StartNew()

function Write-Step([string]$Message) {
    Write-Host ''
    Write-Host "=== $Message ===" -ForegroundColor Cyan
}

function Fail([string]$Message) {
    Write-Host ''
    Write-Host "BUILD FAILED: $Message" -ForegroundColor Red
    exit 1
}

# Run a native executable and fail loudly if it returns a non-zero exit code.
function Invoke-Native {
    param(
        [Parameter(Mandatory)][string]$What,
        [Parameter(Mandatory)][string]$Exe,
        [string[]]$Arguments = @(),
        [string]$WorkingDirectory = $RepoRoot
    )
    Write-Host "> $Exe $($Arguments -join ' ')" -ForegroundColor DarkGray
    Push-Location $WorkingDirectory
    try {
        & $Exe @Arguments
        $code = $LASTEXITCODE
    }
    finally {
        Pop-Location
    }
    if ($code -ne 0) {
        Fail "$What failed (exit code $code). See the output above."
    }
}

function Format-Size([long]$Bytes) {
    if ($Bytes -ge 1MB) { return ('{0:N1} MB' -f ($Bytes / 1MB)) }
    if ($Bytes -ge 1KB) { return ('{0:N1} KB' -f ($Bytes / 1KB)) }
    return "$Bytes B"
}

try {
    Write-Host 'RiftDesk release build' -ForegroundColor Green
    Write-Host "Repository: $RepoRoot"

    # ---------------------------------------------------------------- preconditions
    Write-Step 'Checking prerequisites'

    $missing = @()
    if (-not (Test-Path -LiteralPath (Join-Path $ClientDir 'package.json') -PathType Leaf)) { $missing += 'client/package.json' }
    if (-not (Test-Path -LiteralPath $HostSln -PathType Leaf))                           { $missing += 'host/RiftDesk.sln' }
    if (-not (Test-Path -LiteralPath $HostProj -PathType Leaf))                          { $missing += 'host/RiftDesk.Host/RiftDesk.Host.csproj' }
    if ($missing.Count -gt 0) {
        Fail ("Required project files are missing: {0}. The host and web client must exist before the release build can run." -f ($missing -join ', '))
    }

    $node = Get-Command node -ErrorAction SilentlyContinue
    if (-not $node) { Fail 'Node.js (node) was not found on PATH. Install Node.js 24+ and retry.' }
    $npmCmd = Get-Command npm.cmd -ErrorAction SilentlyContinue
    if (-not $npmCmd) { $npmCmd = Get-Command npm -ErrorAction SilentlyContinue }
    if (-not $npmCmd) { Fail 'npm was not found on PATH. Install Node.js 24+ and retry.' }
    $Npm = $npmCmd.Source
    $dotnetCmd = Get-Command dotnet -ErrorAction SilentlyContinue
    if (-not $dotnetCmd) { Fail 'dotnet was not found on PATH. Install the .NET 8 SDK and retry.' }
    $Dotnet = $dotnetCmd.Source

    Write-Host ("node   {0}  ({1})" -f (& node --version), $node.Source)
    Write-Host ("npm    {0}  ({1})" -f (& $Npm --version), $Npm)
    Write-Host ("dotnet {0}  ({1})" -f (& $Dotnet --version), $Dotnet)

    # ---------------------------------------------------------------- client install
    if ($SkipClientInstall) {
        Write-Step 'Client dependencies (skipped: -SkipClientInstall)'
        if (-not (Test-Path -LiteralPath (Join-Path $ClientDir 'node_modules') -PathType Container)) {
            Fail 'client/node_modules is missing; run without -SkipClientInstall.'
        }
    }
    else {
        Write-Step 'Installing client dependencies (npm install)'
        Invoke-Native -What 'npm install (client)' -Exe $Npm -Arguments @('install', '--no-audit', '--no-fund') -WorkingDirectory $ClientDir
    }

    # ---------------------------------------------------------------- client build
    Write-Step 'Building web client (npm run build)'
    Invoke-Native -What 'npm run build (client)' -Exe $Npm -Arguments @('run', 'build') -WorkingDirectory $ClientDir
    if (-not (Test-Path -LiteralPath (Join-Path $ClientDist 'index.html') -PathType Leaf)) {
        Fail 'client/dist/index.html was not produced by `npm run build`.'
    }
    $clientFileCount = @(Get-ChildItem -LiteralPath $ClientDist -Recurse -File).Count
    Write-Host "client/dist ready: $clientFileCount files" -ForegroundColor Green

    # ---------------------------------------------------------------- tests
    if ($SkipTests) {
        Write-Step 'Tests (skipped: -SkipTests)'
        Write-Host 'WARNING: tests were skipped; do not ship this build.' -ForegroundColor Yellow
    }
    else {
        Write-Step 'Running client tests (npm test)'
        $clientPkg = Get-Content -LiteralPath (Join-Path $ClientDir 'package.json') -Raw | ConvertFrom-Json
        $testScript = $null
        if ($clientPkg.PSObject.Properties.Name -contains 'scripts' -and $clientPkg.scripts -and ($clientPkg.scripts.PSObject.Properties.Name -contains 'test')) {
            $testScript = [string]$clientPkg.scripts.test
        }
        if ([string]::IsNullOrWhiteSpace($testScript)) {
            Fail 'client/package.json has no "test" script; cannot run client tests.'
        }
        $testArgs = @('test')
        # A bare `vitest` script starts watch mode; force a single run.
        if ($testScript -match 'vitest' -and $testScript -notmatch '(vitest\s+(run|--run)|--run)') {
            $testArgs += @('--', '--run')
        }
        Invoke-Native -What 'npm test (client)' -Exe $Npm -Arguments $testArgs -WorkingDirectory $ClientDir

        Write-Step 'Running host tests (dotnet test)'
        Invoke-Native -What 'dotnet test (host)' -Exe $Dotnet -Arguments @('test', $HostSln, '-c', 'Release', '--nologo') -WorkingDirectory $RepoRoot
    }

    # ---------------------------------------------------------------- host publish
    Write-Step 'Publishing host (dotnet publish, self-contained win-x64 single file)'
    if (Test-Path -LiteralPath $PublishDir) {
        Write-Host "Removing previous publish folder: $PublishDir"
        Remove-Item -LiteralPath $PublishDir -Recurse -Force
    }
    New-Item -ItemType Directory -Path $PublishDir -Force | Out-Null

    $publishArgs = @(
        'publish', $HostProj,
        '-c', 'Release',
        '-r', 'win-x64',
        '--self-contained', 'true',
        '-p:PublishSingleFile=true',
        '-p:IncludeNativeLibrariesForSelfExtract=true',
        '-p:DebugType=none',
        '-p:DebugSymbols=false',
        '--nologo',
        '-o', $PublishDir
    )
    Invoke-Native -What 'dotnet publish (host)' -Exe $Dotnet -Arguments $publishArgs -WorkingDirectory $RepoRoot

    # ---------------------------------------------------------------- wwwroot
    Write-Step 'Copying web client into publish wwwroot'
    $wwwroot = Join-Path $PublishDir 'wwwroot'
    if (Test-Path -LiteralPath $wwwroot) {
        Remove-Item -LiteralPath $wwwroot -Recurse -Force
    }
    New-Item -ItemType Directory -Path $wwwroot -Force | Out-Null
    Copy-Item -Path (Join-Path $ClientDist '*') -Destination $wwwroot -Recurse -Force
    if (-not (Test-Path -LiteralPath (Join-Path $wwwroot 'index.html') -PathType Leaf)) {
        Fail 'wwwroot/index.html is missing after copying client/dist.'
    }
    # Ship the README next to the exe so the folder is self-explanatory.
    $readme = Join-Path $RepoRoot 'README.md'
    if (Test-Path -LiteralPath $readme -PathType Leaf) {
        Copy-Item -LiteralPath $readme -Destination (Join-Path $PublishDir 'README.md') -Force
    }

    # ---------------------------------------------------------------- verify
    Write-Step 'Verifying publish output'
    $exePath = Join-Path $PublishDir 'RiftDesk.Host.exe'
    if (-not (Test-Path -LiteralPath $exePath -PathType Leaf)) {
        $found = @(Get-ChildItem -LiteralPath $PublishDir -Filter '*.exe' -File | Select-Object -ExpandProperty Name)
        Fail ("RiftDesk.Host.exe was not found in {0}. Found: {1}" -f $PublishDir, ($(if ($found.Count) { $found -join ', ' } else { 'no .exe files' })))
    }
    $topLevel = @(Get-ChildItem -LiteralPath $PublishDir -File | Sort-Object Name)
    Write-Host 'Publish folder contents (top level):'
    foreach ($f in $topLevel) {
        Write-Host ("  {0,-28} {1,10}" -f $f.Name, (Format-Size $f.Length))
    }
    Write-Host ("  wwwroot/                     {0} files" -f @(Get-ChildItem -LiteralPath $wwwroot -Recurse -File).Count)
    $exeSize = (Get-Item -LiteralPath $exePath).Length
    Write-Host ("Host exe: {0} ({1})" -f $exePath, (Format-Size $exeSize)) -ForegroundColor Green

    # ---------------------------------------------------------------- zip
    if ($NoZip) {
        Write-Step 'Zip (skipped: -NoZip)'
    }
    else {
        Write-Step 'Creating release zip'
        if (Test-Path -LiteralPath $ZipPath) {
            Remove-Item -LiteralPath $ZipPath -Force
        }
        Compress-Archive -Path $PublishDir -DestinationPath $ZipPath -CompressionLevel Optimal
        if (-not (Test-Path -LiteralPath $ZipPath -PathType Leaf)) {
            Fail "Zip archive was not created: $ZipPath"
        }
        $zipSize = (Get-Item -LiteralPath $ZipPath).Length
        Write-Host ("Zip: {0} ({1})" -f $ZipPath, (Format-Size $zipSize)) -ForegroundColor Green
    }

    # ---------------------------------------------------------------- summary
    $Stopwatch.Stop()
    Write-Host ''
    Write-Host '============================================================' -ForegroundColor Green
    Write-Host (" RiftDesk release build OK in {0:N0}s" -f $Stopwatch.Elapsed.TotalSeconds) -ForegroundColor Green
    Write-Host '============================================================' -ForegroundColor Green
    Write-Host (" Host folder : {0}" -f $PublishDir)
    Write-Host (" Host exe    : {0} ({1})" -f $exePath, (Format-Size $exeSize))
    if (-not $NoZip) {
        Write-Host (" Zip archive : {0} ({1})" -f $ZipPath, (Format-Size (Get-Item -LiteralPath $ZipPath).Length))
    }
    Write-Host ' Run the host : .\RiftDesk.Host.exe            (WinForms UI, rotating PIN)'
    Write-Host ' Headless     : .\RiftDesk.Host.exe --headless --port 47800 --pin 246810'
    exit 0
}
catch {
    Write-Host ''
    Write-Host ("BUILD FAILED: {0}" -f $_.Exception.Message) -ForegroundColor Red
    Write-Host $_.ScriptStackTrace -ForegroundColor DarkGray
    exit 1
}
