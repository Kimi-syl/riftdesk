#requires -Version 5.1
# (compatible with Windows PowerShell 5.1; pwsh 7 not required)
<#
  QA protocol conformance runner for RiftDesk.
  Starts a DEDICATED test host (default port 47801, data dir qa/tmp/data) and an
  InputProbe --watch, runs qa/protocol/e2e-protocol.mjs in two phases (main + after-restart
  persistence), then stops everything. Never touches any host instance it did not start.
  Usage: pwsh -File qa/run-protocol.ps1 [-HostExe <path>] [-ProbeExe <path>] [-Port 47801] [-Pin 246810] [-Slow] [-SkipInput]
#>
param(
  [string]$HostExe = '',
  [string]$ProbeExe = '',
  [int]$Port = 47801,
  [string]$Pin = '246810',
  [switch]$Slow,
  [switch]$SkipInput,
  [switch]$KeepData,
  [string]$Tag = 'protocol'
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
Set-Location $repo
$tmp = Join-Path $repo 'qa/tmp'
New-Item -ItemType Directory -Force -Path $tmp, (Join-Path $repo 'qa/logs'), (Join-Path $repo 'qa/screenshots') | Out-Null
$dataDir = Join-Path $tmp 'data'
if (-not $KeepData -and (Test-Path $dataDir)) {
  $resolved = (Resolve-Path $dataDir).Path
  if ($resolved -ne (Join-Path $tmp 'data')) { throw "refusing to clean unexpected path: $resolved" }
  Remove-Item -Recurse -Force $resolved
}
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null

function Resolve-Exe([string]$given, [string[]]$candidates, [string]$label) {
  if ($given) {
    if (-not (Test-Path $given)) { throw "$label not found: $given" }
    return (Resolve-Path $given).Path
  }
  foreach ($c in $candidates) { if (Test-Path $c) { return (Resolve-Path $c).Path } }
  throw "$label not found. Looked for: $($candidates -join ', ')"
}
$hostExe = Resolve-Exe $HostExe @(
  'dist/RiftDesk-Host-win-x64/RiftDesk.Host.exe',
  'host/RiftDesk.Host/bin/Release/net8.0-windows/RiftDesk.Host.exe',
  'host/RiftDesk.Host/bin/Release/net8.0-windows/RiftDesk.Host.dll'
) 'Host executable'
$probeExe = ''
if (-not $SkipInput) {
  $probeExe = Resolve-Exe $ProbeExe @(
    'host/RiftDesk.InputProbe/bin/Release/net8.0-windows/RiftDesk.InputProbe.exe',
    'host/RiftDesk.InputProbe/bin/Release/net8.0-windows/RiftDesk.InputProbe.dll'
  ) 'InputProbe executable'
}
$webroot = Join-Path $repo 'client/dist'
if (-not (Test-Path (Join-Path $webroot 'index.html'))) { throw "client/dist/index.html missing - build the client first (npm run build in client)" }

$probeLog = Join-Path $tmp 'probe-watch.log'
$readyFile = Join-Path $tmp 'ready.json'
$logFile = Join-Path $tmp 'host.log'
$stateFile = Join-Path $tmp 'protocol-state.json'
$outMain = Join-Path $repo "qa/logs/$Tag-main.json"
$outRestart = Join-Path $repo "qa/logs/$Tag-restart.json"
foreach ($f in @($probeLog, $readyFile, $logFile, $stateFile)) { if (Test-Path $f) { Remove-Item -Force $f } }

Write-Host "== RiftDesk QA protocol run =="
Write-Host "host   : $hostExe"
Write-Host "probe  : $(if ($probeExe) { $probeExe } else { '(skipped)' })"
Write-Host "port   : $Port  pin=$Pin  slow=$Slow  data=$dataDir"

$probeProc = $null
if ($probeExe) {
  $probeIsDll = $probeExe.ToLower().EndsWith('.dll')
  $probeArgs = @('--watch', '--seconds', '300', '--out', $probeLog)
  if ($probeIsDll) { $probeProc = Start-Process -FilePath 'dotnet' -ArgumentList (@($probeExe) + $probeArgs) -PassThru -WindowStyle Hidden -RedirectStandardOutput (Join-Path $tmp 'probe-stdout.log') -RedirectStandardError (Join-Path $tmp 'probe-stderr.log') }
  else { $probeProc = Start-Process -FilePath $probeExe -ArgumentList $probeArgs -PassThru -WindowStyle Hidden -RedirectStandardOutput (Join-Path $tmp 'probe-stdout.log') -RedirectStandardError (Join-Path $tmp 'probe-stderr.log') }
  Start-Sleep -Seconds 2
  Write-Host "probe  : started pid=$($probeProc.Id) -> $probeLog"
}

$hostArgs = "--headless --port $Port --bind 127.0.0.1 --pin $Pin --webroot `"$webroot`" --data-dir `"$dataDir`" --ready-file `"$readyFile`" --log-file `"$logFile`""
# Pass the host argv via the environment: Windows PowerShell 5.1 mangles quotes embedded in a
# native command-line argument, which turned --host-args into "true" and made the host exit.
$env:RIFTDESK_HOST_ARGS = $hostArgs
$nodeArgs = @('qa/protocol/e2e-protocol.mjs', '--url', "http://127.0.0.1:$Port", '--pin', $Pin, '--manage-host', $hostExe,
  '--ready-file', $readyFile, '--data-dir', $dataDir, '--log-file', $logFile, '--state', $stateFile, '--host-log', (Join-Path $tmp 'host-stdout.log'))
if ($probeExe) { $nodeArgs += @('--probe-log', $probeLog) } else { $nodeArgs += '--skip-input' }
if ($Slow) { $nodeArgs += '--slow' }
$nodeArgs += @('--out', $outMain)

$exitMain = 0
try {
  & node @nodeArgs
  $exitMain = $LASTEXITCODE
  Write-Host "main phase exit code: $exitMain"
  if (Test-Path $stateFile) {
    Write-Host "`n== restart phase: token persistence across host restart =="
    & node qa/protocol/e2e-protocol.mjs --url "http://127.0.0.1:$Port" --pin $Pin --manage-host $hostExe --host-args $hostArgs --ready-file $readyFile --data-dir $dataDir --log-file $logFile --state $stateFile --host-log (Join-Path $tmp 'host-stdout.log') --phase restart --only persistence --out $outRestart
    Write-Host "restart phase exit code: $LASTEXITCODE"
  }
} finally {
  if ($probeProc -and -not $probeProc.HasExited) { try { Stop-Process -Id $probeProc.Id -Force -ErrorAction SilentlyContinue } catch {} }
}
# leftover test host safety: only kill a process whose command line references our data dir
Get-CimInstance Win32_Process -Filter "Name='RiftDesk.Host.exe' OR Name='dotnet.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -and $_.CommandLine -like "*$dataDir*" } | ForEach-Object { try { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } catch {} }
Write-Host "`n== outputs =="
Write-Host "results: $outMain"
Write-Host "probe  : $probeLog"
Write-Host "host   : $logFile"
if ($exitMain -ne 0) { exit $exitMain }
