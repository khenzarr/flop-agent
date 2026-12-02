[CmdletBinding()]
param([switch]$Now)
$ErrorActionPreference = 'Stop'
$state = Join-Path $PSScriptRoot '.local'
New-Item -ItemType Directory -Path $state -Force | Out-Null
$name = if ($Now) { 'stop-now' } else { 'stop' }
[System.IO.File]::WriteAllText((Join-Path $state $name), 'stop', [System.Text.UTF8Encoding]::new($false))
if ($Now) { Write-Host 'Stop waiting requested. Submitted work is not undone or refunded; its outcome stays recorded.' }
else { Write-Host 'Stop requested. The current session will finish before another job starts.' }
