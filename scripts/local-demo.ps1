param(
    [Parameter(Mandatory)][ValidateSet('Initialize','Start','Stop')][string]$Action,
    [string]$PostgresBin = 'C:\Program Files\PostgreSQL\19\bin'
)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path "$PSScriptRoot/..").Path
$cluster = Join-Path ([IO.Path]::GetTempPath()) 'mandateguard-d3c-local'
$state = Join-Path $cluster 'demo-local'
$db = 'mandateguard_demo_local'
$owner = 'mg_demo_owner'
$runtime = 'mg_demo_runtime'
$writer = 'mg_demo_writer'
$admin = 'mg_d3c_admin'
$psql = Join-Path $PostgresBin 'psql.exe'
$node = (Get-Command node.exe).Source
$processFile = Join-Path $state 'processes.json'

function Read-Secret($path) {
    [Net.NetworkCredential]::new('', (Import-Clixml -LiteralPath $path)).Password
}
function Get-LocalSecret($name) {
    $path = Join-Path $state "$name.clixml"
    if (!(Test-Path -LiteralPath $path)) {
        $random = [guid]::NewGuid().ToString('N') + [guid]::NewGuid().ToString('N')
        ConvertTo-SecureString $random -AsPlainText -Force | Export-Clixml -LiteralPath $path
    }
    Read-Secret $path
}
function Invoke-DemoSql($database, $role, $secret, $sql, $options = @()) {
    $old = $env:PGPASSWORD
    try {
        $env:PGPASSWORD = $secret
        $output = $sql | & $psql -X -w -qAt -v ON_ERROR_STOP=1 -h 127.0.0.1 -p 55439 -U $role -d $database @options 2>$null
        if ($LASTEXITCODE -ne 0) { throw "Local PostgreSQL step failed for $database as $role." }
        $output
    } finally { $env:PGPASSWORD = $old }
}
function Assert-Target($database, $role, $password) {
    $identity = Invoke-DemoSql $database $role $password "SELECT concat_ws('|',current_database(),current_user,host(inet_server_addr()),inet_server_port());"
    if ($identity -ne "$database|$role|127.0.0.1|55439") { throw 'Local PostgreSQL identity mismatch.' }
}
function Get-RunningDemo {
    if (!(Test-Path -LiteralPath $processFile)) { return }
    foreach ($record in @(Get-Content -LiteralPath $processFile -Raw | ConvertFrom-Json)) {
        $process = Get-Process -Id $record.Id -ErrorAction SilentlyContinue
        if ($process -and $process.Path -eq $node -and $process.StartTime.ToFileTimeUtc().ToString() -eq $record.Start) { $process }
    }
}
function Start-DemoProcess($name, $directory, $arguments) {
    $options = @{
        FilePath = $node; WorkingDirectory = $directory; ArgumentList = $arguments
        WindowStyle = 'Hidden'; PassThru = $true
        RedirectStandardOutput = Join-Path $state "$name.log"
        RedirectStandardError = Join-Path $state "$name.error.log"
    }
    if ($name -eq 'frontend') {
        $options.Environment = @{
            DATABASE_URL = $null; REGISTRY_DATABASE_URL = $null; DOTENV_CONFIG_PATH = $null
            APPROVAL_HMAC_SECRET = $null; APPROVAL_HMAC_PREVIOUS_SECRETS = $null
            LLM_API_KEY = $null; LLM_FALLBACK_API_KEY = $null; CHANNEL3_API_KEY = $null
            PAYPAL_CLIENT_ID = $null; PAYPAL_CLIENT_SECRET = $null
            PAYPAL_BUSINESS_EMAIL = $null; PAYPAL_WEBHOOK_ID = $null
        }
    }
    Start-Process @options
}

Push-Location $root
try {
    if ($Action -eq 'Stop') {
        foreach ($process in @(Get-RunningDemo)) { $process.Kill(); $process.WaitForExit(5000) | Out-Null }
        if (Test-Path -LiteralPath $processFile) { Remove-Item -LiteralPath $processFile }
        $pgCtl = Join-Path $PostgresBin 'pg_ctl.exe'
        & $pgCtl status -D (Join-Path $cluster 'postgres') | Out-Null
        if ($LASTEXITCODE -eq 0) { & "$PSScriptRoot/local-shopify-dev.ps1" -Action StopDatabase -PostgresBin $PostgresBin }
        return
    }
    if (@(Get-RunningDemo).Count) {
        if ($Action -eq 'Start' -and @(Get-RunningDemo).Count -eq 2) { Write-Output 'http://127.0.0.1:5173/app/'; return }
        throw 'Stop demo processes before restarting or reapplying migrations.'
    }
    & "$PSScriptRoot/local-shopify-dev.ps1" -Action StartDatabase -PostgresBin $PostgresBin | Out-Null
    $clusterSecret = Read-Secret (Join-Path $cluster 'admin.clixml')
    Assert-Target postgres $admin $clusterSecret
    $data = Invoke-DemoSql postgres $admin $clusterSecret "SHOW data_directory"
    if (($data -replace '/', '\') -ne (Join-Path $cluster 'postgres')) { throw 'Unexpected PostgreSQL data directory.' }
    New-Item -ItemType Directory -Force -Path $state | Out-Null

    $exists = Invoke-DemoSql postgres $admin $clusterSecret "SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname='$db'"
    if ($exists -and $exists -ne $owner) { throw 'Unexpected owner of the existing demo database.' }
    $initialize = $Action -eq 'Initialize' -or !$exists -or !(Test-Path -LiteralPath (Join-Path $state 'initialized'))
    $secrets = @{}
    foreach ($role in @($owner,$runtime,$writer)) {
        $present = Invoke-DemoSql postgres $admin $clusterSecret "SELECT rolname FROM pg_roles WHERE rolname='$role'"
        if ($present -and !(Test-Path -LiteralPath (Join-Path $state "$role.clixml"))) { throw 'Existing demo role has no matching local credential file.' }
        $secrets[$role] = Get-LocalSecret $role
        if (!$present) {
            $password = $secrets[$role]
            Invoke-DemoSql postgres $admin $clusterSecret "CREATE ROLE $role LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS PASSWORD '$password';"
        }
    }
    if (!$exists) { Invoke-DemoSql postgres $admin $clusterSecret "CREATE DATABASE $db OWNER $owner TEMPLATE template0;" }
    function Local-Url($role) { 'postgresql://{0}:{1}@127.0.0.1:55439/{2}' -f $role,$secrets[$role],$db }
    Assert-Target $db $owner $secrets[$owner]
    $env:NODE_ENV = 'development'
    $env:PGSSLMODE = 'disable'
    $env:HOST = '127.0.0.1'
    $env:PORT = '3000'
    $env:DEMO_MODE = 'false'
    $env:PAYPAL_SANDBOX_ENABLED = 'false'
    $env:PAYPAL_BASE_URL = 'https://api-m.sandbox.paypal.com'
    $env:APP_BASE_URL = 'http://127.0.0.1:5173'
    $env:VITE_USE_MOCK = 'false'
    $env:LLM_MODE = 'replay'
    $env:CHANNEL3_API_KEY = ''
    $env:SHOPIFY_DISCOVERY_ENABLED = 'true'
    $env:SHOPIFY_ENRICHMENT_ENABLED = 'false'
    $env:INCLUDE_DEMO_LISTINGS = 'true'
    $env:DEMO_STORE_DOMAINS = 'demo.localhost'
    $env:MIGRATE_ON_START = 'false'
    $env:DOTENV_CONFIG_PATH = Join-Path $state 'unused.env'
    if ($initialize) {
        Invoke-DemoSql $db $owner $secrets[$owner] "REVOKE CONNECT, TEMP ON DATABASE $db FROM PUBLIC; GRANT CONNECT ON DATABASE $db TO $runtime,$writer;"
        $env:DATABASE_URL = Local-Url $owner
        & $node server/src/migratePostgres.js
        if ($LASTEXITCODE) { throw 'Demo migration failed.' }
        $options = @('-v','schema=public','-v',"runtime=$runtime",'-v',"writer=$writer")
        Invoke-DemoSql $db $owner $secrets[$owner] (Get-Content -LiteralPath "$PSScriptRoot/registry-grants.sql" -Raw) $options
        Set-Content -LiteralPath (Join-Path $state 'initialized') -Value 'ready'
    }
    $env:REGISTRY_DATABASE_URL = Local-Url $writer
    $env:DATABASE_URL = Local-Url $runtime
    try { & $node scripts/local-demo-registry.js; if ($LASTEXITCODE) { throw 'Demo registry setup failed.' } }
    finally { Remove-Item Env:REGISTRY_DATABASE_URL -ErrorAction SilentlyContinue }
    Assert-Target $db $runtime $secrets[$runtime]
    Assert-Target $db $writer $secrets[$writer]
    $grants = Invoke-DemoSql $db $owner $secrets[$owner] "SELECT count(*) FROM schema_migrations; SELECT has_schema_privilege('$runtime','public','CREATE'),has_table_privilege('$runtime','website_registry','INSERT'),has_table_privilege('$writer','website_registry','INSERT'),has_table_privilege('$writer','proposals','SELECT'),has_column_privilege('$runtime','paypal_webhook_events','event_id','INSERT');"
    if ($grants[1] -ne 'f|f|t|f|t') { throw 'Unexpected runtime or writer role privileges.' }
    Write-Output "Verified $db with $($grants[0]) migrations and restricted logins."
    if ($Action -eq 'Initialize') { return }

    foreach ($localPort in @(3000,5173)) {
        if (Get-NetTCPConnection -LocalPort $localPort -State Listen -ErrorAction SilentlyContinue) { throw "Port $localPort is already in use." }
    }
    $env:DOTENV_CONFIG_PATH = Join-Path $root '.env'
    & $node -e "const v=require('dotenv').parse(require('fs').readFileSync('.env')); process.exit(v.APPROVAL_HMAC_SECRET?.trim() ? 0 : 3)"
    if ($LASTEXITCODE -eq 3 -and !$env:APPROVAL_HMAC_SECRET) { $env:APPROVAL_HMAC_SECRET = Get-LocalSecret 'approval-signing' }
    elseif ($LASTEXITCODE -notin @(0,3)) { throw 'Could not read the private root configuration.' }
    $started = @()
    try {
        $started += Start-DemoProcess 'backend' $root @('server/src/index.js')
        $started += Start-DemoProcess 'frontend' (Join-Path $root 'web') @('node_modules/vite/bin/vite.js','--host','127.0.0.1','--port','5173','--strictPort')
        $started | ForEach-Object { @{ Id = $_.Id; Start = $_.StartTime.ToFileTimeUtc().ToString() } } | ConvertTo-Json | Set-Content -LiteralPath $processFile
        for ($i = 0; $i -lt 30; $i++) {
            if (@(Get-RunningDemo).Count -ne 2) { throw 'A demo process exited. Check the local startup logs.' }
            try {
                $health = Invoke-RestMethod 'http://127.0.0.1:5173/api/health' -TimeoutSec 2
                if ($health.status -eq 'ok') { Write-Output 'http://127.0.0.1:5173/app/'; return }
            } catch { Start-Sleep -Milliseconds 500 }
        }
        throw 'The local frontend could not reach the backend health endpoint.'
    } catch {
        foreach ($process in $started) { if (!$process.HasExited) { $process.Kill() } }
        throw
    }
} finally { Pop-Location }
