$ErrorActionPreference = 'Stop'
& codex plugin marketplace add $PSScriptRoot
if ($LASTEXITCODE) { throw 'Local marketplace registration failed' }
& codex plugin add pirten@pirten-local
if ($LASTEXITCODE) { throw 'Plugin installation failed' }
