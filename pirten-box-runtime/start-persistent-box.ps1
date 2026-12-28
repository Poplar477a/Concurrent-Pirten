<#
.SYNOPSIS
    Persistent Full-In-Container-Permission Isolated Devbox Launcher
.DESCRIPTION
    Creates/reuses a persistent Docker container (default: pirten-devbox) with:
      - Full in-container root permissions (writable rootfs, apt/pip/npm/venv all work and persist across restarts)
      - Direct outbound internet (Docker bridge)
      - Strict host isolation preserved:
          * ONLY mounts -Workspace -> /workspace:rw (zero other host drives, corpus, ~/.ssh, or runtime dir)
          * NEVER --privileged, NEVER mounts /var/run/docker.sock
          * Enforces Docker Desktop >= 4.98.0 and WSL >= 3.0.3 (CVE-2026-112917)
      - API keys passed ONLY via ephemeral `docker exec -e` (NEVER persisted in `docker inspect` or `/workspace`)
      - Defaults to Full Access auto-approval (-AutoMode default $true) and configurable -ReasoningEffort (default "ultra")
.EXAMPLE
    .\start-persistent-box.ps1
.EXAMPLE
    .\start-persistent-box.ps1 -Tool codex -EnableTestApi
.EXAMPLE
    .\start-persistent-box.ps1 -Tool claude -ReasoningEffort xhigh
.EXAMPLE
    .\start-persistent-box.ps1 -Tool shell
.EXAMPLE
    .\start-persistent-box.ps1 -ResetContainer
.EXAMPLE
    .\start-persistent-box.ps1 -RemountPreservingState
#>
[CmdletBinding()]
param(
    [string]$Workspace = "E:\pirten-workspace",

    [string]$TestDataset = "E:\curated_test_dataset",

    [string]$ContainerName = "pirten-devbox",

    [string]$Slot = "",

    [ValidateSet("codex", "claude", "opencode", "shell")]
    [string]$Tool = "codex",

    [bool]$AutoMode = $true,

    [ValidateSet("", "none", "low", "medium", "high", "xhigh", "max", "ultra")]
    [string]$ReasoningEffort = "ultra",

    [switch]$EnableTestApi,

    [ValidateSet("pirten", "commandcode", "deepseek")]
    [string]$PirtenProvider = "pirten",

    [ValidateSet("commandcode", "deepseek", "custom")]
    [string]$TestProvider = "commandcode",

    [string]$PirtenBaseUrl = "",

    [string]$PirtenModel = "",

    [string]$TestApiBaseUrl = "",

    [string]$TestModel = "",

    [string]$ImageName = "pirten-airgap-box:local",

    [switch]$ResetContainer,

    [switch]$RemountPreservingState,

    [switch]$StopContainer,

    [switch]$UpdateKey,

    [switch]$ClearSavedKeys,

    [string]$Command = ""
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$script:MinDockerDesktop = [version]"4.98.0"
$script:MinWsl = [version]"3.0.3"
$script:RuntimeDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$script:SecretDir = Join-Path $script:RuntimeDir ".secrets"

function Write-Info { param([string]$Msg) Write-Host "[DevBox] $Msg" -ForegroundColor Cyan }
function Write-Warn { param([string]$Msg) Write-Host "[DevBox] $Msg" -ForegroundColor Yellow }
function Write-Fail { param([string]$Msg) [Console]::Error.WriteLine("[DevBox] 错误：$Msg"); exit 1 }

function Get-NativeText {
    param([string]$Exe, [string[]]$Arguments)
    $prev = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        $raw = & $Exe @Arguments 2>$null
        if ($LASTEXITCODE -ne 0) { return "" }
    } catch {
        return ""
    } finally {
        $ErrorActionPreference = $prev
    }
    return ((@($raw) -join "`n") -replace "`0", "").Trim()
}

function Normalize-PathString {
    param([string]$PathValue)
    if ([string]::IsNullOrWhiteSpace($PathValue)) { Write-Fail "Workspace 不能为空。" }
    $trimmed = $PathValue.Trim()
    if ($trimmed.StartsWith("\\")) { Write-Fail "禁止网络共享或设备路径：$trimmed" }
    if (-not [System.IO.Path]::IsPathRooted($trimmed)) {
        $trimmed = Join-Path (Get-Location).Path $trimmed
    }
    $full = [System.IO.Path]::GetFullPath($trimmed)
    $root = [System.IO.Path]::GetPathRoot($full)
    if ($full.Length -gt $root.Length) { $full = $full.TrimEnd("\", "/") }
    return $full
}

function Assert-SafeWorkspacePath {
    param([string]$Candidate)
    $root = [System.IO.Path]::GetPathRoot($Candidate)
    if ($Candidate.Equals($root, [System.StringComparison]::OrdinalIgnoreCase) -or ($Candidate -match '^[A-Za-z]:\\?$')) {
        Write-Fail "严禁挂载整个驱动器根目录：$Candidate"
    }
    $blockedSubtree = @(
        $env:SystemRoot, $env:ProgramFiles, ${env:ProgramFiles(x86)},
        $env:ProgramData, $env:APPDATA, $env:LOCALAPPDATA, $script:RuntimeDir
    ) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | ForEach-Object { Normalize-PathString $_ }

    foreach ($b in $blockedSubtree) {
        if ($Candidate.Equals($b, [System.StringComparison]::OrdinalIgnoreCase) -or
            $Candidate.StartsWith(($b + "\"), [System.StringComparison]::OrdinalIgnoreCase) -or
            $b.StartsWith(($Candidate + "\"), [System.StringComparison]::OrdinalIgnoreCase)) {
            Write-Fail "严禁挂载系统目录或运行时脚本目录：$Candidate"
        }
    }
    foreach ($h in @($env:USERPROFILE, [Environment]::GetFolderPath("UserProfile")) | Where-Object { $_ } | Select-Object -Unique) {
        $nh = Normalize-PathString $h
        if ($Candidate.Equals($nh, [System.StringComparison]::OrdinalIgnoreCase) -or
            $nh.StartsWith(($Candidate + "\"), [System.StringComparison]::OrdinalIgnoreCase)) {
            Write-Fail "严禁挂载用户主目录或其上级：$Candidate"
        }
        foreach ($sub in @("Desktop", "Documents", "Downloads", "OneDrive", ".ssh", ".aws", ".gnupg", ".kube", ".docker", ".codex", ".claude")) {
            $bad = Join-Path $nh $sub
            if ($Candidate.Equals($bad, [System.StringComparison]::OrdinalIgnoreCase) -or
                $Candidate.StartsWith(($bad + "\"), [System.StringComparison]::OrdinalIgnoreCase)) {
                Write-Fail "严禁挂载敏感个人或凭据目录：$Candidate"
            }
        }
    }
    if (-not (Test-Path -LiteralPath $Candidate -PathType Container)) {
        Write-Fail "隔离工作目录不存在：$Candidate"
    }
    $item = Get-Item -LiteralPath $Candidate -Force
    if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
        Write-Fail "为防符号链接越权，禁止挂载重解析点目录：$Candidate"
    }
}

function Assert-DockerAndWslSafe {
    if ((Get-NativeText "docker" @("info", "--format", "{{.ServerVersion}}")) -eq "") {
        Write-Fail "Docker Desktop 未运行。请先启动 Docker Desktop 后重试。"
    }
    if ((Get-NativeText "docker" @("info", "--format", "{{.KernelVersion}}")) -notmatch "linuxkit") {
        $plat = Get-NativeText "docker" @("version", "--format", "{{.Server.Platform.Name}}")
        if ($plat -notmatch "^Docker Desktop (\d+\.\d+\.\d+)") {
            Write-Fail "无法确认 Docker Desktop 版本（需 >= $script:MinDockerDesktop 防 CVE-2026-112917）。"
        }
        if ([version]$Matches[1] -lt $script:MinDockerDesktop) {
            Write-Fail "Docker Desktop 版本过旧（当前 $($Matches[1])，需要 >= $script:MinDockerDesktop）。"
        }
        $wslOut = Get-NativeText "wsl" @("--version")
        if ($wslOut -notmatch "(\d+\.\d+\.\d+)") {
            Write-Fail "无法读取 WSL 版本（需要 >= $script:MinWsl）。"
        }
        if ([version]$Matches[1] -lt $script:MinWsl) {
            Write-Fail "WSL 版本过旧（当前 $($Matches[1])，需要 >= $script:MinWsl）。"
        }
    }
    $imgId = Get-NativeText "docker" @("image", "inspect", $ImageName, "--format", "{{.Id}}")
    if ([string]::IsNullOrWhiteSpace($imgId)) {
        Write-Fail "镜像 $ImageName 尚未就绪。"
    }
}

function Read-SecretFromPrompt {
    param([string]$PromptText)
    $sec = Read-Host -AsSecureString $PromptText
    if ($null -eq $sec -or $sec.Length -eq 0) { Write-Fail "API Key 不能为空。" }
    $bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
    try {
        $plain = [System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
    } finally {
        [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
        $sec.Dispose()
    }
    if ([string]::IsNullOrWhiteSpace($plain)) { Write-Fail "API Key 不能为空。" }
    return $plain.Trim()
}

function Get-SecretFilePath {
    param([string]$Channel, [string]$Provider)
    $safeCh = ($Channel -replace '[^a-zA-Z0-9_-]', '').ToLowerInvariant()
    $safePr = ($Provider -replace '[^a-zA-Z0-9_-]', '').ToLowerInvariant()
    return (Join-Path $script:SecretDir ("{0}-{1}.dpapi" -f $safeCh, $safePr))
}

function Get-SavedDpapiSecret {
    param([string]$Channel, [string]$Provider)
    $path = Get-SecretFilePath -Channel $Channel -Provider $Provider
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { return "" }
    try {
        $enc = [System.IO.File]::ReadAllText($path, [System.Text.Encoding]::UTF8).Trim()
        if ([string]::IsNullOrWhiteSpace($enc)) { return "" }
        $sec = ConvertTo-SecureString -String $enc
        $bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
        try {
            return ([System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)).Trim()
        } finally {
            [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
            $sec.Dispose()
        }
    } catch {
        Write-Warn "读取已保存的加密密钥失败（可能切换了 Windows 用户），将重新提示输入。"
        return ""
    }
}

function Save-DpapiSecret {
    param([string]$Channel, [string]$Provider, [string]$PlainValue)
    if ([string]::IsNullOrWhiteSpace($PlainValue)) { return }
    if (-not (Test-Path -LiteralPath $script:SecretDir -PathType Container)) {
        New-Item -ItemType Directory -Path $script:SecretDir -Force | Out-Null
        $currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
        & icacls $script:SecretDir /inheritance:r /grant:r "${currentUser}:(OI)(CI)F" "SYSTEM:(OI)(CI)F" 2>$null | Out-Null
    }
    $path = Get-SecretFilePath -Channel $Channel -Provider $Provider
    $sec = ConvertTo-SecureString -String $PlainValue.Trim() -AsPlainText -Force
    try {
        $enc = ConvertFrom-SecureString -SecureString $sec
    } finally {
        $sec.Dispose()
    }
    [System.IO.File]::WriteAllText($path, $enc, (New-Object System.Text.UTF8Encoding($false)))
    $enc = $null
}

function Resolve-PirtenSecret {
    param([string]$Provider, [switch]$AllowEmpty)
    if ($UpdateKey -and -not $AllowEmpty) {
        $fresh = Read-SecretFromPrompt "请输入新的 $Provider API Key（输入不回显，将使用 Windows DPAPI 加密持久化）"
        Save-DpapiSecret -Channel "pirten" -Provider $Provider -PlainValue $fresh
        Write-Info "已使用本机 Windows DPAPI 加密持久化 $Provider API Key（存于 $script:SecretDir，不进入 /workspace 或 docker inspect）。"
        return $fresh
    }
    switch ($Provider) {
        "commandcode" {
            if (-not [string]::IsNullOrWhiteSpace($env:COMMANDCODE_API_KEY)) {
                Write-Info "CLI 通道复用宿主机环境变量 COMMANDCODE_API_KEY。"
                return $env:COMMANDCODE_API_KEY.Trim()
            }
            $saved = Get-SavedDpapiSecret -Channel "pirten" -Provider "commandcode"
            if (-not [string]::IsNullOrWhiteSpace($saved)) {
                Write-Info "CLI 通道复用已持久化的本机 DPAPI 加密密钥（commandcode）。"
                return $saved
            }
            if ($AllowEmpty) { return "" }
            $entered = Read-SecretFromPrompt "请输入 CommandCode API Key（输入不回显，首次输入后自动加密持久化）"
            Save-DpapiSecret -Channel "pirten" -Provider "commandcode" -PlainValue $entered
            return $entered
        }
        "deepseek" {
            if (-not [string]::IsNullOrWhiteSpace($env:DEEPSEEK_API_KEY)) {
                Write-Info "CLI 通道复用宿主机环境变量 DEEPSEEK_API_KEY。"
                return $env:DEEPSEEK_API_KEY.Trim()
            }
            $saved = Get-SavedDpapiSecret -Channel "pirten" -Provider "deepseek"
            if (-not [string]::IsNullOrWhiteSpace($saved)) {
                Write-Info "CLI 通道复用已持久化的本机 DPAPI 加密密钥（deepseek）。"
                return $saved
            }
            if ($AllowEmpty) { return "" }
            $entered = Read-SecretFromPrompt "请输入 DeepSeek API Key（输入不回显，首次输入后自动加密持久化）"
            Save-DpapiSecret -Channel "pirten" -Provider "deepseek" -PlainValue $entered
            return $entered
        }
        default {
            if (-not [string]::IsNullOrWhiteSpace($env:PIRTEN_API_KEY)) {
                return $env:PIRTEN_API_KEY.Trim()
            }
            $saved = Get-SavedDpapiSecret -Channel "pirten" -Provider "pirten"
            if (-not [string]::IsNullOrWhiteSpace($saved)) {
                Write-Info "CLI 通道复用已持久化的本机 DPAPI 加密密钥（pirten，免重复输入）。"
                return $saved
            }
            if ($AllowEmpty) { return "" }
            $entered = Read-SecretFromPrompt "请输入 Pirten API Key（输入不回显，首次输入后自动用 Windows DPAPI 加密持久化）"
            Save-DpapiSecret -Channel "pirten" -Provider "pirten" -PlainValue $entered
            Write-Info "已使用本机 Windows DPAPI 加密持久化 Pirten API Key（下次启动无需再输入；加 -UpdateKey 可更换）。"
            return $entered
        }
    }
}

function Resolve-TestSecret {
    param([string]$Provider)
    switch ($Provider) {
        "deepseek" {
            if (-not [string]::IsNullOrWhiteSpace($env:DEEPSEEK_API_KEY)) {
                Write-Info "测试 API 复用宿主机环境变量 DEEPSEEK_API_KEY。"
                return $env:DEEPSEEK_API_KEY.Trim()
            }
            $saved = Get-SavedDpapiSecret -Channel "test" -Provider "deepseek"
            if (-not [string]::IsNullOrWhiteSpace($saved)) { return $saved }
            $entered = Read-SecretFromPrompt "请输入 DeepSeek 测试 API Key（输入不回显，自动加密持久化）"
            Save-DpapiSecret -Channel "test" -Provider "deepseek" -PlainValue $entered
            return $entered
        }
        "commandcode" {
            if (-not [string]::IsNullOrWhiteSpace($env:COMMANDCODE_API_KEY)) {
                Write-Info "测试 API 复用宿主机环境变量 COMMANDCODE_API_KEY。"
                return $env:COMMANDCODE_API_KEY.Trim()
            }
            $saved = Get-SavedDpapiSecret -Channel "test" -Provider "commandcode"
            if (-not [string]::IsNullOrWhiteSpace($saved)) { return $saved }
            $entered = Read-SecretFromPrompt "请输入 CommandCode 测试 API Key（输入不回显，自动加密持久化）"
            Save-DpapiSecret -Channel "test" -Provider "commandcode" -PlainValue $entered
            return $entered
        }
        default {
            if (-not [string]::IsNullOrWhiteSpace($env:TEST_API_KEY)) {
                return $env:TEST_API_KEY.Trim()
            }
            $saved = Get-SavedDpapiSecret -Channel "test" -Provider "custom"
            if (-not [string]::IsNullOrWhiteSpace($saved)) { return $saved }
            $entered = Read-SecretFromPrompt "请输入自定义测试 API Key（输入不回显，自动加密持久化）"
            Save-DpapiSecret -Channel "test" -Provider "custom" -PlainValue $entered
            return $entered
        }
    }
}

if ($ClearSavedKeys) {
    if (Test-Path -LiteralPath $script:SecretDir -PathType Container) {
        Remove-Item -LiteralPath $script:SecretDir -Recurse -Force
        Write-Info "已清除 $script:SecretDir 下所有持久化加密密钥。"
    } else {
        Write-Info "当前无已持久化的加密密钥。"
    }
    exit 0
}

Assert-DockerAndWslSafe

if ($StopContainer) {
    Write-Info "正在停止持久化容器 $ContainerName（容器内数据与已装软件保留）..."
    & docker stop $ContainerName 2>$null | Out-Null
    Write-Info "已停止。"
    exit 0
}

$safeWorkspace = Normalize-PathString $Workspace
Assert-SafeWorkspacePath $safeWorkspace

$safeDataset = ""
if (-not [string]::IsNullOrWhiteSpace($TestDataset)) {
    $safeDataset = Normalize-PathString $TestDataset
    Assert-SafeWorkspacePath $safeDataset
    if ($safeDataset.Equals($safeWorkspace, [System.StringComparison]::OrdinalIgnoreCase) -or
        $safeDataset.StartsWith(($safeWorkspace + "\"), [System.StringComparison]::OrdinalIgnoreCase) -or
        $safeWorkspace.StartsWith(($safeDataset + "\"), [System.StringComparison]::OrdinalIgnoreCase)) {
        Write-Fail "测试集目录不得与工作目录重叠：$safeDataset vs $safeWorkspace"
    }
}

$targetCreateImage = $ImageName
$snapshotImage = ($ContainerName + "-snapshot:local").ToLowerInvariant()

if ($ResetContainer) {
    Write-Warn "正在重建持久化容器 $ContainerName（宿主机 $safeWorkspace 代码保留，仅重置容器内系统层）..."
    & docker rm -f $ContainerName 2>$null | Out-Null
} elseif ($RemountPreservingState) {
    $existingForCommit = Get-NativeText "docker" @("ps", "-a", "--filter", ("name=^/" + $ContainerName + "$"), "--format", "{{.ID}}")
    if (-not [string]::IsNullOrWhiteSpace($existingForCommit)) {
        Write-Info "正在优雅停止 $ContainerName 并无损打包容器系统层（保留 /root/.codex 对话记录与所有已装依赖）..."
        & docker stop -t 20 $ContainerName | Out-Null
        if ($LASTEXITCODE -ne 0) { Write-Fail "停止容器 $ContainerName 失败。" }

        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        try {
            & docker commit $ContainerName $snapshotImage 2>$null | Out-Null
            $commitExit = $LASTEXITCODE
        } finally {
            $ErrorActionPreference = $prevEap
        }

        if ($commitExit -ne 0) {
            Write-Warn "docker commit 不可用（基础镜像已更新），自动改用二进制安全 docker export/import 无损迁移容器文件系统..."
            $exportTar = Join-Path $env:TEMP ("{0}-snapshot-{1}.tar" -f $ContainerName, [Guid]::NewGuid().ToString("N").Substring(0, 8))
            try {
                & docker export -o $exportTar $ContainerName
                if ($LASTEXITCODE -ne 0) { Write-Fail "导出容器文件系统 $ContainerName 失败。" }
                & docker import `
                    --change "ENV PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" `
                    --change "ENV DEBIAN_FRONTEND=noninteractive" `
                    --change "ENV PYTHONDONTWRITEBYTECODE=1" `
                    --change "ENV PYTHONUNBUFFERED=1" `
                    --change "WORKDIR /workspace" `
                    $exportTar $snapshotImage | Out-Null
                if ($LASTEXITCODE -ne 0) { Write-Fail "导入容器状态快照 $snapshotImage 失败。" }
            } finally {
                if (Test-Path -LiteralPath $exportTar) {
                    Remove-Item -LiteralPath $exportTar -Force -ErrorAction SilentlyContinue
                }
            }
        }

        & docker rm $ContainerName | Out-Null
        if ($LASTEXITCODE -ne 0) { Write-Fail "移除旧容器 $ContainerName 失败。" }
        $targetCreateImage = $snapshotImage
        Write-Info "容器状态快照已保存至 $snapshotImage，准备带新挂载点重建 $ContainerName..."
    }
}

# Resolve provider defaults
if ([string]::IsNullOrWhiteSpace($PirtenBaseUrl)) {
    $PirtenBaseUrl = switch ($PirtenProvider) {
        "commandcode" { "https://api.commandcode.ai/provider/v1" }
        "deepseek"    { "https://api.deepseek.com/v1" }
        default       { "https://free.pirten.com" }
    }
}
if ([string]::IsNullOrWhiteSpace($PirtenModel)) {
    $PirtenModel = switch ($PirtenProvider) {
        "commandcode" { "deepseek/deepseek-v4.1-flash" }
        "deepseek"    { "deepseek-flash" }
        default       { "gpt-6.3-astra" }
    }
}
if ([string]::IsNullOrWhiteSpace($TestApiBaseUrl)) {
    $TestApiBaseUrl = switch ($TestProvider) {
        "deepseek" { "https://api.deepseek.com/v1" }
        "custom"   { "" }
        default    { "https://api.commandcode.ai/provider/v1" }
    }
}
if ([string]::IsNullOrWhiteSpace($TestModel)) {
    $TestModel = switch ($TestProvider) {
        "deepseek" { "deepseek-flash" }
        default    { "deepseek/deepseek-v4.1-flash" }
    }
}

# Ensure persistent container exists & is running (created with ZERO API keys in docker inspect!)
$existingId = Get-NativeText "docker" @("ps", "-a", "--filter", ("name=^/" + $ContainerName + "$"), "--format", "{{.ID}}")
if ([string]::IsNullOrWhiteSpace($existingId)) {
    $mountDesc = "$safeWorkspace -> /workspace:rw"
    if (-not [string]::IsNullOrWhiteSpace($safeDataset)) {
        $mountDesc += ", $safeDataset -> /test-dataset:ro"
    }
    Write-Info "创建持久化容器 $ContainerName（镜像 $targetCreateImage | 容器内 root 满权限 | 挂载：$mountDesc）..."
    $createArgs = @(
        "run", "-d",
        "--name", $ContainerName,
        "--restart", "unless-stopped",
        "--user", "0:0",
        "--pids-limit", "8192",
        "-v", ($safeWorkspace + ":/workspace:rw")
    )
    if (-not [string]::IsNullOrWhiteSpace($safeDataset)) {
        $createArgs += @("-v", ($safeDataset + ":/test-dataset:ro"))
    }
    $createArgs += @(
        "-w", "/workspace",
        "--entrypoint", "sleep",
        $targetCreateImage,
        "infinity"
    )
    & docker @createArgs | Out-Null
    if ($LASTEXITCODE -ne 0) { Write-Fail "创建持久化容器 $ContainerName 失败。" }
} else {
    $runningState = Get-NativeText "docker" @("inspect", "-f", "{{.State.Running}}", $ContainerName)
    if ($runningState -ne "true") {
        Write-Info "正在唤醒已存在的持久化容器 $ContainerName（保留上次安装的依赖与对话历史）..."
        & docker start $ContainerName | Out-Null
        if ($LASTEXITCODE -ne 0) { Write-Fail "启动持久化容器 $ContainerName 失败。" }
    } else {
        Write-Info "复用运行中的持久化容器 $ContainerName（保留所有已装环境与状态）。"
    }
}

$mountedDatasetDest = ""
$mountsJson = Get-NativeText "docker" @("inspect", "-f", "{{json .Mounts}}", $ContainerName)
if (-not [string]::IsNullOrWhiteSpace($mountsJson)) {
    try {
        foreach ($m in ($mountsJson | ConvertFrom-Json)) {
            if ($m.Destination -eq "/test-dataset") {
                $mountedDatasetDest = [string]$m.Source
                break
            }
        }
    } catch {
        $mountedDatasetDest = ""
    }
}
if (-not [string]::IsNullOrWhiteSpace($safeDataset) -and [string]::IsNullOrWhiteSpace($mountedDatasetDest)) {
    Write-Warn "容器 $ContainerName 尚未挂载 /test-dataset；如需无损保留历史并挂载测试集，请运行：.\start-persistent-box.ps1 -RemountPreservingState"
}

$prevPirtenKey = $env:PIRTEN_API_KEY
$prevLlmKey = $env:LLM_API_KEY

try {
    $execEnvArgs = @(
        "-e", "HOME=/root",
        "-e", ("PIRTEN_TOOL=" + $Tool),
        "-e", ("PIRTEN_MODEL=" + $PirtenModel),
        "-e", ("PIRTEN_DIRECT_NETWORK=1"),
        "-e", ("PIRTEN_DIRECT_BASE_URL=" + $PirtenBaseUrl),
        "-e", ("PIRTEN_AUTO_MODE=" + $(if ($AutoMode) { "1" } else { "0" })),
        "-e", ("PIRTEN_REASONING_EFFORT=" + $ReasoningEffort)
    )
    if (-not [string]::IsNullOrWhiteSpace($mountedDatasetDest)) {
        $execEnvArgs += @("-e", "TEST_DATASET_DIR=/test-dataset")
    }

    if ($Tool -ne "shell") {
        $pKey = Resolve-PirtenSecret -Provider $PirtenProvider
        $env:PIRTEN_API_KEY = $pKey
        $pKey = $null
        $execEnvArgs += @("-e", "PIRTEN_API_KEY")
    } else {
        $pKey = Resolve-PirtenSecret -Provider $PirtenProvider -AllowEmpty
        if (-not [string]::IsNullOrWhiteSpace($pKey)) {
            $env:PIRTEN_API_KEY = $pKey
            $pKey = $null
            $execEnvArgs += @("-e", "PIRTEN_API_KEY")
        }
    }

    if ($EnableTestApi) {
        if ([string]::IsNullOrWhiteSpace($TestApiBaseUrl)) {
            Write-Fail "TestProvider=custom 时必须提供 -TestApiBaseUrl。"
        }
        $tKey = Resolve-TestSecret -Provider $TestProvider
        $env:LLM_API_KEY = $tKey
        $tKey = $null
        $execEnvArgs += @(
            "-e", "LLM_API_KEY",
            "-e", ("LLM_BASE_URL=" + $TestApiBaseUrl),
            "-e", ("DIP_V4_LLM_BASE_URL=" + $TestApiBaseUrl),
            "-e", ("LLM_MODEL=" + $TestModel),
            "-e", ("DIP_V4_LLM_MODEL=" + $TestModel)
        )
    }

    $effortLabel = if ([string]::IsNullOrWhiteSpace($ReasoningEffort)) { "default" } else { $ReasoningEffort }
    $autoLabel = if ($AutoMode) { "FullAccess自动" } else { "按需确认" }
    Write-Info "进入持久化容器 $ContainerName：容器内 root 满权限 | 直连联网 | 权限=$autoLabel | 思考=$effortLabel"
    if (-not [string]::IsNullOrWhiteSpace($mountedDatasetDest)) {
        Write-Info "宿主机隔离仍生效：仅挂载 $safeWorkspace -> /workspace:rw 及 $mountedDatasetDest -> /test-dataset:ro（只读，无 --privileged、无 docker.sock）"
    } else {
        Write-Info "宿主机隔离仍生效：仅挂载 $safeWorkspace -> /workspace:rw（无 --privileged、无 docker.sock、无其他宿主机盘）"
    }

    $workDirInContainer = "/workspace"
    if (-not [string]::IsNullOrWhiteSpace($Slot)) {
        if ($Slot -notmatch '^[a-zA-Z0-9_-]{1,32}$') {
            Write-Fail "Slot 名称仅允许 1~32 位字母、数字、下划线或连字符：$Slot"
        }
        $slotSafe = $Slot.ToLowerInvariant()
        $slotDir = "/workspace-wt/$slotSafe"
        $slotBranch = "wt/$slotSafe"
        $slotTmp = "/tmp/wt-$slotSafe"
        $initSlotCmd = @"
set -euo pipefail
mkdir -p /workspace-wt "$slotTmp"
if [ ! -e "$slotDir/.git" ]; then
  if git -C /workspace/document-parser show-ref --verify --quiet "refs/heads/$slotBranch"; then
    git -C /workspace/document-parser worktree add "$slotDir" "$slotBranch"
  else
    git -C /workspace/document-parser worktree add -b "$slotBranch" "$slotDir" v4-archive-pilot
  fi
fi
"@
        $initB64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes(($initSlotCmd -replace "`r`n", "`n")))
        & docker exec -u 0:0 $ContainerName bash -lc "printf %s $initB64 | base64 -d | bash -s"
        if ($LASTEXITCODE -ne 0) { Write-Fail "初始化并行工作树槽位 $slotSafe 失败。" }
        $workDirInContainer = $slotDir
        $execEnvArgs += @(
            "-e", ("PIRTEN_SLOT=" + $slotSafe),
            "-e", ("TMPDIR=" + $slotTmp)
        )
        Write-Info "并行槽位隔离已启用：Slot=$slotSafe | Worktree=$slotDir (分支 $slotBranch) | CODEX_HOME=/root/.codex-wt/$slotSafe | TMPDIR=$slotTmp"
    }

    $hasExecCmd = -not [string]::IsNullOrWhiteSpace($Command)
    $interactiveFlags = if ($hasExecCmd) { @("-i") } else { @("-it") }

    $execArgs = @("exec") + $interactiveFlags + @("-u", "0:0", "-w", $workDirInContainer) + $execEnvArgs + @($ContainerName, "/opt/pirten-runtime/sandbox-entrypoint.sh")
    if ($hasExecCmd) {
        $cmdB64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes(($Command -replace "`r`n", "`n")))
        $execArgs += @("bash", "-lc", "printf %s $cmdB64 | base64 -d | bash -s")
    }

    & docker @execArgs
    $exitCode = $LASTEXITCODE
} finally {
    if ($null -eq $prevPirtenKey) { Remove-Item Env:PIRTEN_API_KEY -ErrorAction SilentlyContinue } else { $env:PIRTEN_API_KEY = $prevPirtenKey }
    if ($null -eq $prevLlmKey) { Remove-Item Env:LLM_API_KEY -ErrorAction SilentlyContinue } else { $env:LLM_API_KEY = $prevLlmKey }
}

exit $exitCode
