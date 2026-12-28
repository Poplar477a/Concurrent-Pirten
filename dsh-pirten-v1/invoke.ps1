param([string]$ManifestPath,[int]$MaxParallel,[string]$RepoPath,[string]$WorkspaceKey,[string]$BaseBranch)
$ErrorActionPreference='Stop'
if (-not $env:PATHEXT) { $env:PATHEXT = ".COM;.EXE;.BAT;.CMD" }
if ((Get-Command docker).Source -notlike "*docker.exe") { throw "Docker executable resolution failed" }
try {
    & 'E:/pirten-box-runtime/dispatch-exec.ps1' @PSBoundParameters
} catch {
    $kind=$_.Exception.GetType().Name
    $line=$_.InvocationInfo.ScriptLineNumber
    $trace=[regex]::Matches($_.ScriptStackTrace,'(?:line|行)\s*(\d+)') | ForEach-Object { $_.Groups[1].Value }
    [Console]::Error.WriteLine("Failure $kind dispatch-exec.ps1:$line trace "+($trace -join ','))
    exit 1
}

