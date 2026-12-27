param([Parameter(Mandatory)][ValidateSet('Start','Stop')][string]$Action)

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path "$PSScriptRoot/..").Path
$state = Join-Path $env:LOCALAPPDATA 'MandateGuard/paypal-webhook'
$cloudflared = Join-Path $env:LOCALAPPDATA 'MandateGuard/tools/cloudflared.exe'
$stateFile = Join-Path $state 'processes.json'
$log = Join-Path $state 'tunnel.log'
$hostnamePattern = 'https://[a-z0-9-]+\.trycloudflare\.com'
function Get-TrackedProcesses {
    if (!(Test-Path -LiteralPath $stateFile)) { return }
    foreach ($record in @(Get-Content -LiteralPath $stateFile -Raw | ConvertFrom-Json)) {
        $process = Get-Process -Id $record.Id -ErrorAction SilentlyContinue
        if ($process -and $process.Path -eq $record.Path -and $process.StartTime.ToFileTimeUtc().ToString() -eq $record.Start) {
            $process
        }
    }
}
function Get-WebhookUrl {
    if (Test-Path -LiteralPath $log) {
        $match = Select-String -LiteralPath $log -Pattern $hostnamePattern | Select-Object -First 1
        if ($match) { $match.Matches[0].Value + '/api/paypal/webhook' }
    }
}

$running = @(Get-TrackedProcesses)
if ($Action -eq 'Stop') {
    foreach ($process in $running) { $process.Kill(); $process.WaitForExit(5000) | Out-Null }
    if (Test-Path -LiteralPath $stateFile) { Remove-Item -LiteralPath $stateFile }
    return
}
if ($running.Count -eq 2) { Get-WebhookUrl; return }
if ($running.Count) { throw 'Stop the remaining relay or tunnel process before starting again.' }
if (!(Test-Path -LiteralPath $cloudflared)) { $cloudflared = (Get-Command cloudflared.exe).Source }
if ((Invoke-RestMethod 'http://127.0.0.1:3000/api/health' -TimeoutSec 5).status -ne 'ok') { throw 'Start the local demo backend first.' }
if (Get-NetTCPConnection -LocalPort 4389 -State Listen -ErrorAction SilentlyContinue) { throw 'Relay port 4389 is already in use.' }

New-Item -ItemType Directory -Path $state -Force | Out-Null
$started = @()
try {
    $node = (Get-Command node.exe).Source
    $started += Start-Process -FilePath $node -WorkingDirectory $root -ArgumentList 'scripts/paypal-webhook-relay.js' -WindowStyle Hidden -PassThru
    $started += Start-Process -FilePath $cloudflared -WorkingDirectory $state -ArgumentList @('tunnel','--url','http://127.0.0.1:4389','--protocol','http2','--no-autoupdate') -RedirectStandardError $log -RedirectStandardOutput (Join-Path $state 'tunnel.out.log') -WindowStyle Hidden -PassThru
    $started | ForEach-Object { @{ Id=$_.Id; Path=$_.Path; Start=$_.StartTime.ToFileTimeUtc().ToString() } } |
        ConvertTo-Json | Set-Content -LiteralPath $stateFile
    for ($i = 0; $i -lt 45; $i++) {
        if (@(Get-TrackedProcesses).Count -ne 2) { throw 'The relay or tunnel exited during startup.' }
        $url = Get-WebhookUrl
        if ($url) { Write-Output $url; return }
        Start-Sleep -Seconds 1
    }
    throw 'Cloudflare did not provide a temporary URL.'
} catch {
    foreach ($process in $started) { if (!$process.HasExited) { $process.Kill() } }
    if (Test-Path -LiteralPath $stateFile) { Remove-Item -LiteralPath $stateFile }
    throw
}
