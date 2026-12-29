[CmdletBinding()]
param([switch]$Uninstall)
$ErrorActionPreference = 'Stop'
if ($Uninstall) {
    & python -B (Join-Path $PSScriptRoot 'uninstall.py')
    if ($LASTEXITCODE) { throw 'Pirten uninstall failed' }
    return
}

& codex plugin marketplace add $PSScriptRoot
if ($LASTEXITCODE) { throw 'Local marketplace registration failed' }
& codex plugin add pirten@pirten-local
if ($LASTEXITCODE) { throw 'Plugin installation failed' }
