[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$KeyFile,
    [switch]$Replace
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if ($env:OS -ne 'Windows_NT') { throw 'This identity vault requires Windows current-user encryption.' }
$projectRoot = Split-Path -Parent $PSScriptRoot
$vault = Join-Path $projectRoot '.local\vault'
$destination = Join-Path $vault 'did-key.dpapi'
if ((Test-Path -LiteralPath $destination) -and -not $Replace) {
    throw 'A DID key file already exists. Use -Replace to change it.'
}
$content = $null
$secure = $null
try {
    try { $content = [System.IO.File]::ReadAllText((Resolve-Path -LiteralPath $KeyFile).Path) }
    catch { throw 'Could not read the DID key file.' }
    if ([string]::IsNullOrWhiteSpace($content) -or $content.Length -gt 1048576) { throw 'The DID key file is empty or too large.' }
    $secure = ConvertTo-SecureString -String $content -AsPlainText -Force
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
    [System.IO.File]::WriteAllText($destination, (ConvertFrom-SecureString -SecureString $secure), [System.Text.UTF8Encoding]::new($false))
    Write-Host 'DID key file stored with Windows current-user encryption.'
    Write-Host 'Optional local identity storage only. Direct miner payments use the FLOP wallet; this does not link rewards or register a DID.'
} finally {
    $content = $null
    $secure = $null
}
