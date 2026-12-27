param(
    [Parameter(Mandatory)]
    [ValidateSet('Initialize', 'StartDatabase', 'StartApp', 'StopDatabase')]
    [string]$Action,
    [string]$PostgresBin = 'C:\Program Files\PostgreSQL\19\bin'
)

$ErrorActionPreference = 'Stop'
$runtime = Join-Path ([IO.Path]::GetTempPath()) 'mandateguard-d3c-local'
$data = Join-Path $runtime 'postgres'
$port = 55439
$db = 'mandateguard_test_d3c'
$admin = 'mg_d3c_admin'
$appRole = 'mg_d3c_app'
$psql = Join-Path $PostgresBin 'psql.exe'
$pgCtl = Join-Path $PostgresBin 'pg_ctl.exe'
$adminSecret = Join-Path $runtime 'admin.clixml'
$appSecret = Join-Path $runtime 'app.clixml'

function New-LocalPassword {
    [guid]::NewGuid().ToString('N') + [guid]::NewGuid().ToString('N')
}
function Save-LocalPassword($Password, $Path) {
    ConvertTo-SecureString $Password -AsPlainText -Force | Export-Clixml -LiteralPath $Path
}
function Read-LocalPassword($Path) {
    [Net.NetworkCredential]::new('', (Import-Clixml -LiteralPath $Path)).Password
}
function Start-IsolatedPostgres {
    if (!(Test-Path -LiteralPath (Join-Path $data 'PG_VERSION'))) { throw 'Initialize the isolated test cluster first.' }
    & $pgCtl status -D $data | Out-Null
    if ($LASTEXITCODE -eq 0) { return }
    $start = @{
        FilePath = $pgCtl
        ArgumentList = @('start','-w','-D',('"' + $data + '"'),'-l',('"' + (Join-Path $runtime 'postgres.log') + '"'),
            '-o',('"-h 127.0.0.1 -p ' + $port + '"'))
        WindowStyle = 'Hidden'
        PassThru = $true
        RedirectStandardOutput = Join-Path $runtime 'pg-start.log'
        RedirectStandardError = Join-Path $runtime 'pg-start.error.log'
    }
    $process = Start-Process @start
    $process.WaitForExit()
    if ($process.ExitCode) { throw 'Could not start the isolated test cluster.' }
}
function Invoke-IsolatedSql($Database, $Role, $Password, $Sql) {
    $previousPassword = $env:PGPASSWORD
    try {
        $env:PGPASSWORD = $Password
        $output = $Sql | & $psql -X -w -qAt -v ON_ERROR_STOP=1 -h 127.0.0.1 -p $port -U $Role -d $Database
        if ($LASTEXITCODE) { throw 'Local test database verification or initialization failed.' }
        $output
    } finally {
        $env:PGPASSWORD = $previousPassword
    }
}
function Confirm-IsolatedDatabase($Database, $Role, $Password) {
    $identity = Invoke-IsolatedSql $Database $Role $Password "SELECT concat_ws('|', current_database(), current_user, host(inet_server_addr()), inet_server_port(), current_setting('data_directory'));"
    $expected = "$Database|$Role|127.0.0.1|$port|$data"
    if (($identity -replace '/', '\') -ne $expected) { throw 'Local test database identity did not match.' }
}

switch ($Action) {
    Initialize {
        if (Test-Path -LiteralPath $runtime) { throw 'The isolated runtime directory already exists. Inspect it before continuing.' }
        if (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) { throw 'The isolated PostgreSQL port is already in use.' }
        New-Item -ItemType Directory -Path $runtime | Out-Null
        $adminPassword = New-LocalPassword
        $appPassword = New-LocalPassword
        Save-LocalPassword $adminPassword $adminSecret
        Save-LocalPassword $appPassword $appSecret
        $passwordFile = Join-Path $runtime 'init-password.txt'
        try {
            Set-Content -LiteralPath $passwordFile -Value $adminPassword -Encoding ascii
            & (Join-Path $PostgresBin 'initdb.exe') -D $data -U $admin --auth=scram-sha-256 --encoding=UTF8 --locale=C "--pwfile=$passwordFile"
            if ($LASTEXITCODE) { throw 'Could not initialize the isolated test cluster.' }
        } finally {
            Remove-Item -LiteralPath $passwordFile -ErrorAction SilentlyContinue
        }
        Start-IsolatedPostgres
        Confirm-IsolatedDatabase postgres $admin $adminPassword
        $contents = Invoke-IsolatedSql postgres $admin $adminPassword "SELECT count(*) FROM pg_database WHERE datname NOT IN ('postgres','template0','template1'); SELECT count(*) FROM pg_tables WHERE schemaname='public';"
        if (($contents -join '|') -ne '0|0') { throw 'The new cluster contains unexpected databases or tables.' }
        Invoke-IsolatedSql postgres $admin $adminPassword "CREATE ROLE $appRole LOGIN PASSWORD '$appPassword'; CREATE DATABASE $db OWNER $appRole TEMPLATE template0;"
        Confirm-IsolatedDatabase $db $admin $adminPassword
        $tables = Invoke-IsolatedSql $db $appRole $appPassword "SELECT count(*) FROM pg_tables WHERE schemaname='public';"
        if ($tables -ne '0') { throw 'The isolated test database is not empty.' }
        Write-Output "Verified empty local test database $db on 127.0.0.1:$port."
    }
    StartDatabase { Start-IsolatedPostgres }
    StopDatabase {
        & $pgCtl stop -D $data -m fast -w
        if ($LASTEXITCODE) { throw 'Could not stop the isolated test cluster.' }
    }
    StartApp {
        Start-IsolatedPostgres
        $adminPassword = Read-LocalPassword $adminSecret
        $appPassword = Read-LocalPassword $appSecret
        Confirm-IsolatedDatabase $db $admin $adminPassword
        $env:DATABASE_URL = "postgresql://${appRole}:${appPassword}@127.0.0.1:${port}/$db"
        $env:PGSSLMODE = 'disable'
        $env:NODE_ENV = 'development'
        $env:HOST = '127.0.0.1'
        $env:PORT = '3000'
        $env:DEMO_MODE = 'false'
        $env:SHOPIFY_DISCOVERY_ENABLED = 'true'
        $env:VITE_USE_MOCK = 'false'
        $env:LLM_MODE = 'replay'
        $env:DOTENV_CONFIG_PATH = Join-Path $runtime 'unused.env'
        foreach ($key in @('SHOPIFY_UCP_PROFILE_URL', 'LLM_FALLBACK_PROVIDER', 'LLM_FALLBACK_MODEL', 'LLM_FALLBACK_API_KEY', 'CHANNEL3_API_KEY', 'PAYPAL_CLIENT_ID', 'PAYPAL_CLIENT_SECRET')) {
            Remove-Item "Env:$key" -ErrorAction SilentlyContinue
        }
        Push-Location (Join-Path $PSScriptRoot '..')
        try { npm.cmd run dev }
        finally { Pop-Location; Remove-Item Env:DATABASE_URL -ErrorAction SilentlyContinue }
    }
}
