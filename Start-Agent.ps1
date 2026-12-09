[CmdletBinding()]
param(
    [ValidateSet('run', 'dry-run', 'discover', 'doctor', 'status', 'reconcile', 'demo')][string]$Mode = 'run',
    [switch]$Once,
    [string]$Config = 'config.json'
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$projectRoot = $PSScriptRoot
$entry = Join-Path $projectRoot 'src\cli.mjs'
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw 'Node.js 22 or later is required.' }
if (-not (Test-Path -LiteralPath (Join-Path $projectRoot 'node_modules'))) { throw 'Install project dependencies first.' }
$configPath = if ([System.IO.Path]::IsPathRooted($Config)) { $Config } else { Join-Path $projectRoot $Config }
$nodeArgs = @($entry, $Mode, '--config', $configPath)
if ($Once) { $nodeArgs += '--once' }
$plainPassword = $null
$payload = $null
$securePassword = $null
Push-Location $projectRoot
try {
    if ($Mode -eq 'run') {
        $migrationPath = Join-Path $projectRoot '.local\vps-migration.json'
        if (Test-Path -LiteralPath $migrationPath) {
            $migration = Get-Content -LiteralPath $migrationPath -Raw | ConvertFrom-Json
            if ($migration.active -eq $true) { throw 'This wallet is running on the VPS. Stop the VPS service before enabling a local runner.' }
        }
        if ($env:OS -ne 'Windows_NT') { throw 'The unattended wallet vault requires Windows.' }
        $passwordPath = Join-Path $projectRoot '.local\vault\wallet-password.dpapi'
        if (-not (Test-Path -LiteralPath $passwordPath)) { throw 'Import your encrypted wallet with scripts\Import-Wallet.ps1 first.' }
        try {
            $sealed = [System.IO.File]::ReadAllText($passwordPath)
            $securePassword = ConvertTo-SecureString -String $sealed
            $plainPassword = [System.Net.NetworkCredential]::new('', $securePassword).Password
        } catch { throw 'Could not unlock the wallet vault for this Windows user. Import the wallet again on this account.' }
        $payload = @{ walletPassword = $plainPassword } | ConvertTo-Json -Compress
        $oldEncoding = $OutputEncoding
        try {
            $OutputEncoding = [System.Text.UTF8Encoding]::new($false)
            $payload | & node @nodeArgs
            $agentExit = $LASTEXITCODE
        } finally { $OutputEncoding = $oldEncoding }
    } else {
        & node @nodeArgs
        $agentExit = $LASTEXITCODE
    }
    if ($agentExit -ne 0) { throw "Agent stopped with exit code $agentExit. Review the displayed status." }
} finally {
    $plainPassword = $null
    $payload = $null
    $securePassword = $null
    Pop-Location
}
