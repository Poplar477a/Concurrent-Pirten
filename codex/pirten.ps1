$ErrorActionPreference = 'Stop'

function Stop-Launcher {
    param(
        [Parameter(Mandatory = $true)]
        [string] $Message,
        [int] $ExitCode = 1
    )

    [Console]::Error.WriteLine("pirten.ps1: $Message")
    exit $ExitCode
}

function Invoke-LauncherTarget {
    param(
        [Parameter(Mandatory = $true)]
        [string] $ExecutableName,
        [Parameter(Mandatory = $true)]
        [string] $TargetPath,
        [object[]] $Arguments = @()
    )

    if (-not (Test-Path -LiteralPath $TargetPath -PathType Leaf)) {
        Stop-Launcher "required file is missing: $([System.IO.Path]::GetFileName($TargetPath))"
    }

    $command = Get-Command -Name $ExecutableName -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -eq $command) {
        Stop-Launcher "required dependency is unavailable: $ExecutableName" 127
    }

    if ($ExecutableName -eq 'python') {
        & $command.Source -B $TargetPath @Arguments
    } else {
        & $command.Source $TargetPath @Arguments
    }
    $exitCode = $LASTEXITCODE
    exit $exitCode
}

$pythonTarget = [System.IO.Path]::GetFullPath(
    (Join-Path -Path $PSScriptRoot -ChildPath 'plugins/pirten/scripts/pirten.py')
)
$terminalTarget = [System.IO.Path]::GetFullPath(
    (Join-Path -Path $PSScriptRoot -ChildPath '../plugin/terminal.mjs')
)
$webTarget = [System.IO.Path]::GetFullPath(
    (Join-Path -Path $PSScriptRoot -ChildPath '../plugin/codex-web.mjs')
)

if ($args.Count -eq 0 -or $args[0] -ceq 'panel') {
    $panelArguments = @()
    if ($args.Count -gt 1) {
        $panelArguments = @($args[1..($args.Count - 1)])
    }
    Invoke-LauncherTarget -ExecutableName 'node' -TargetPath $terminalTarget -Arguments $panelArguments
}

if ($args.Count -eq 1 -and $args[0] -ceq 'web') {
    Invoke-LauncherTarget -ExecutableName 'node' -TargetPath $webTarget
}

Invoke-LauncherTarget -ExecutableName 'python' -TargetPath $pythonTarget -Arguments $args
