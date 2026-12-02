[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$KeystorePath,
    [switch]$Replace
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if ($env:OS -ne 'Windows_NT') { throw 'This wallet vault requires Windows current-user encryption.' }
$projectRoot = Split-Path -Parent $PSScriptRoot
$vault = Join-Path $projectRoot '.local\vault'
$walletPath = Join-Path $vault 'wallet.json'
$passwordPath = Join-Path $vault 'wallet-password.dpapi'
if (((Test-Path -LiteralPath $walletPath) -or (Test-Path -LiteralPath $passwordPath)) -and -not $Replace) {
    throw 'A wallet already exists. Use -Replace only when you intend to change the agent wallet.'
}
$loader = Join-Path $projectRoot 'src\credentials.mjs'
if (-not (Test-Path -LiteralPath (Join-Path $projectRoot 'node_modules'))) {
    throw 'Install project dependencies before importing the wallet.'
}
try {
    $keystoreText = [System.IO.File]::ReadAllText((Resolve-Path -LiteralPath $KeystorePath).Path)
    $keystore = $keystoreText | ConvertFrom-Json
} catch { throw 'Could not read the encrypted Polkadot wallet JSON.' }
$securePassword = Read-Host 'Encrypted wallet password' -AsSecureString
$plainPassword = $null
$payload = $null
try {
    $plainPassword = [System.Net.NetworkCredential]::new('', $securePassword).Password
    $payload = @{ keystore = $keystore; walletPassword = $plainPassword } | ConvertTo-Json -Depth 30 -Compress
    $oldEncoding = $OutputEncoding
    try {
        $OutputEncoding = [System.Text.UTF8Encoding]::new($false)
        $address = ($payload | & node $loader validate-import 2>$null | Out-String).Trim()
        $importExit = $LASTEXITCODE
    } finally { $OutputEncoding = $oldEncoding }
    if ($importExit -ne 0 -or $address -notmatch '^[1-9A-HJ-NP-Za-km-z]{46,50}$') {
        throw 'Wallet validation failed. Check the JSON format and password.'
    }
    New-Item -ItemType Directory -Path $vault -Force | Out-Null
    $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl = [System.Security.AccessControl.DirectorySecurity]::new()
    $acl.SetAccessRuleProtection($true, $false)
    $rule = [System.Security.AccessControl.FileSystemAccessRule]::new($identity, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
    $acl.AddAccessRule($rule)
    if ($PSVersionTable.PSVersion.Major -ge 6) {
        [System.IO.FileSystemAclExtensions]::SetAccessControl([System.IO.DirectoryInfo]::new($vault), $acl)
    } else {
        [System.IO.DirectoryInfo]::new($vault).SetAccessControl($acl)
    }
    $sealed = ConvertFrom-SecureString -SecureString $securePassword
    [System.IO.File]::WriteAllText($passwordPath, $sealed, [System.Text.UTF8Encoding]::new($false))
    [System.IO.File]::WriteAllText($walletPath, $keystoreText, [System.Text.UTF8Encoding]::new($false))
    Write-Host "Wallet imported: $address"
    Write-Host 'The password is protected for this Windows user. No transaction was signed.'
} finally {
    $plainPassword = $null
    $payload = $null
    $securePassword = $null
}
