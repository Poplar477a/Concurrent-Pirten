<#
.SYNOPSIS
    Isolated Docker Sandbox Launcher (Air-Gapped 127.0.0.1 Proxy Mode OR Direct-Network Directory-Isolated Mode)
.DESCRIPTION
    Mounts ONLY -Workspace -> /workspace:rw (zero host drives/profiles/corpus/docker.sock,
    --read-only rootfs, --cap-drop=ALL, no-new-privileges, non-root uid 1000, ephemeral /home/node tmpfs).

    Two network modes:
      - Default (Air-Gapped): --network none + host 127.0.0.1 RAM-only key proxy + opt-in zero-key download proxy.
      - -DirectNetwork: Standard Docker bridge outbound network with API keys passed in container RAM only
        (never written to /workspace disk), skipping all local proxies for zero-overhead direct streaming.
.EXAMPLE
    .\start-airgap-box.ps1 -Workspace E:\pirten-workspace -Tool codex -DirectNetwork -AutoMode -ReasoningEffort ultra
.EXAMPLE
    .\start-airgap-box.ps1 -Workspace E:\pirten-workspace -Tool codex -DirectNetwork -EnableTestApi -AutoMode -ReasoningEffort ultra
.EXAMPLE
    .\start-airgap-box.ps1 -Workspace E:\pirten-workspace -Tool codex -EnableTestApi -EnableDownloadProxy
#>
[CmdletBinding()]
param(
    [string]$Workspace = "E:\pirten-workspace",

    [string]$TestDataset = "",

    [ValidateSet("codex", "claude", "opencode", "shell")]
    [string]$Tool = "codex",

    [ValidateSet("airgap", "parser")]
    [string]$RuntimeImage = "airgap",

    [switch]$OfflineOnly,

    [switch]$DirectNetwork,

    [switch]$AutoMode,

    [ValidateSet("", "none", "low", "medium", "high", "xhigh", "max", "ultra")]
    [string]$ReasoningEffort = "",

    [switch]$EnablePirtenApi,

    [switch]$EnableTestApi,

    [switch]$EnableDownloadProxy,

    [switch]$DownloadFetchOnly,

    [switch]$AllowTunFakeIp,

    [ValidateSet("pirten", "commandcode", "deepseek")]
    [string]$PirtenProvider = "pirten",

    [ValidateSet("commandcode", "deepseek", "custom")]
    [string]$TestProvider = "commandcode",

    [string]$DownloadPreset = "all",

    [string]$DownloadExtraDomains = "",

    [string]$PirtenBaseUrl = "",

    [string]$PirtenModel = "",

    [string]$TestApiBaseUrl = "",

    [string]$TestModel = "",

    [int]$PirtenPort = 18080,

    [int]$TestApiPort = 18081,

    [int]$DownloadPort = 18082,

    [string]$ImageName = "pirten-airgap-box:local",

    [string]$ParserImageName = "deepseek-workspace-document-parser:v4-prod-20261225",

    [switch]$UpdateKey,

    [switch]$ClearSavedKeys,

    [string]$Command = "",

    [string[]]$CommandArgs = @()
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$script:MinDockerDesktop = [version]"4.98.0"
$script:MinWsl = [version]"3.0.3"
$script:RuntimeDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$script:SecretDir = Join-Path $script:RuntimeDir ".secrets"

function Write-Info { param([string]$Msg) Write-Host "[AirgapBox] $Msg" -ForegroundColor Cyan }
function Write-Warn { param([string]$Msg) Write-Host "[AirgapBox] $Msg" -ForegroundColor Yellow }
function Write-Fail { param([string]$Msg) [Console]::Error.WriteLine("[AirgapBox] 错误：$Msg"); exit 1 }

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
            Write-Fail "严禁挂载系统目录或隔离运行时自身目录：$Candidate"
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
    param([string]$TargetImage)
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
    foreach ($img in @($ImageName, $TargetImage) | Select-Object -Unique) {
        $imgId = Get-NativeText "docker" @("image", "inspect", $img, "--format", "{{.Id}}")
        if ([string]::IsNullOrWhiteSpace($imgId)) {
            Write-Fail "离线镜像 $img 尚未就绪。"
        }
    }
}

function Find-HostPython {
    foreach ($cand in @("python", "python3", "py")) {
        $cmd = Get-Command $cand -ErrorAction SilentlyContinue
        if ($null -ne $cmd) { return $cmd.Source }
    }
    Write-Fail "宿主机未找到 Python 3（用于运行 127.0.0.1 本地代理）。"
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

function Wait-LocalProxyHealth {
    param([int]$Port, [int]$TimeoutSeconds = 10)
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
        try {
            $resp = Invoke-WebRequest -Uri ("http://127.0.0.1:" + $Port + "/healthz") -TimeoutSec 2 -UseBasicParsing
            if ($resp.StatusCode -eq 200) { return }
        } catch {
            Start-Sleep -Milliseconds 150
        }
    }
    Write-Fail "宿主机 127.0.0.1:$Port 本地代理启动超时。"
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
        Write-Warn "读取已保存的加密密钥失败，将重新提示输入。"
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
    param([string]$Provider)
    if ($UpdateKey) {
        $fresh = Read-SecretFromPrompt "请输入新的 $Provider API Key（输入不回显，将用 Windows DPAPI 加密持久化）"
        Save-DpapiSecret -Channel "pirten" -Provider $Provider -PlainValue $fresh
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
            $entered = Read-SecretFromPrompt "请输入 Pirten API Key（输入不回显，首次输入后自动用 Windows DPAPI 加密持久化）"
            Save-DpapiSecret -Channel "pirten" -Provider "pirten" -PlainValue $entered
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

function Resolve-TestSecret {
    param([string]$Provider)
    switch ($Provider) {
        "deepseek" {
            if (-not [string]::IsNullOrWhiteSpace($env:DEEPSEEK_API_KEY)) {
                Write-Info "测试 API 通道复用宿主机环境变量 DEEPSEEK_API_KEY（不落盘）。"
                return $env:DEEPSEEK_API_KEY.Trim()
            }
            return Read-SecretFromPrompt "请输入 DeepSeek 测试 API Key（输入不回显，不落盘）"
        }
        "commandcode" {
            if (-not [string]::IsNullOrWhiteSpace($env:COMMANDCODE_API_KEY)) {
                Write-Info "测试 API 通道复用宿主机环境变量 COMMANDCODE_API_KEY（不落盘）。"
                return $env:COMMANDCODE_API_KEY.Trim()
            }
            return Read-SecretFromPrompt "请输入 CommandCode 测试 API Key（输入不回显，不落盘）"
        }
        default {
            if (-not [string]::IsNullOrWhiteSpace($env:TEST_API_KEY)) {
                return $env:TEST_API_KEY.Trim()
            }
            return Read-SecretFromPrompt "请输入自定义测试 API Key（输入不回显，不落盘）"
        }
    }
}

if ($OfflineOnly -and $DirectNetwork) {
    Write-Fail "-OfflineOnly 与 -DirectNetwork 互斥，请只选其一。"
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

$targetSandboxImage = if ($RuntimeImage -eq "parser") { $ParserImageName } else { $ImageName }
if ($RuntimeImage -eq "parser" -and $Tool -ne "shell") {
    Write-Warn "RuntimeImage=parser 仅用于 Python/document-parser 测试运行时，已自动切换 Tool=shell。"
    $Tool = "shell"
}

$safeWorkspace = Normalize-PathString $Workspace
Assert-SafeWorkspacePath $safeWorkspace
Assert-DockerAndWslSafe -TargetImage $targetSandboxImage

$sessionId = [Guid]::NewGuid().ToString("N").Substring(0, 10)
$sockVolume = "pirten-sock-$sessionId"
$relayName = "pirten-relay-$sessionId"
$sandboxName = "pirten-sandbox-$sessionId"

$needPirten = (-not $OfflineOnly) -and (($Tool -ne "shell") -or $EnablePirtenApi.IsPresent)
$needTest = (-not $OfflineOnly) -and $EnableTestApi.IsPresent
$needDownloadProxy = (-not $OfflineOnly) -and (-not $DirectNetwork) -and $EnableDownloadProxy.IsPresent
$needAnyRelay = (-not $DirectNetwork) -and ($needPirten -or $needTest -or $needDownloadProxy)

$keyProxyProc = $null
$dlProxyProc = $null
$prevPirtenHostKey = $env:PIRTEN_HOST_API_KEY
$prevTestHostKey = $env:TEST_HOST_API_KEY
$prevDirectPirtenKey = $env:PIRTEN_API_KEY
$prevDirectLlmKey = $env:LLM_API_KEY

try {
    $directEnvArgs = @()

    if ($DirectNetwork) {
        Write-Info "联网模式：直连联网（Docker bridge）+ 严格目录隔离（仅挂载 $safeWorkspace -> /workspace:rw）"
        if ($needPirten) {
            $pKey = Resolve-PirtenSecret -Provider $PirtenProvider
            $env:PIRTEN_API_KEY = $pKey
            $pKey = $null
            $directEnvArgs += @("-e", "PIRTEN_API_KEY")
        }
        if ($needTest) {
            if ([string]::IsNullOrWhiteSpace($TestApiBaseUrl)) {
                Write-Fail "TestProvider=custom 时必须提供 -TestApiBaseUrl（HTTPS 地址）。"
            }
            Write-Warn "注意：-DirectNetwork -EnableTestApi 会将测试 API 密钥通过环境变量传入容器内存（不写入磁盘）。"
            $tKey = Resolve-TestSecret -Provider $TestProvider
            $env:LLM_API_KEY = $tKey
            $tKey = $null
            $directEnvArgs += @(
                "-e", "LLM_API_KEY",
                "-e", ("LLM_BASE_URL=" + $TestApiBaseUrl),
                "-e", ("DIP_V4_LLM_BASE_URL=" + $TestApiBaseUrl),
                "-e", ("LLM_MODEL=" + $TestModel),
                "-e", ("DIP_V4_LLM_MODEL=" + $TestModel)
            )
        }
    } elseif ($needAnyRelay) {
        $relayRoutes = @()
        $pythonExe = Find-HostPython

        if ($needPirten -or $needTest) {
            $proxyScript = Join-Path $script:RuntimeDir "host_key_proxy.py"
            if (-not (Test-Path -LiteralPath $proxyScript)) { Write-Fail "缺少宿主机密钥代理脚本：$proxyScript" }

            $proxyArgs = @($proxyScript)

            if ($needPirten) {
                $pKey = Resolve-PirtenSecret -Provider $PirtenProvider
                $env:PIRTEN_HOST_API_KEY = $pKey
                $pKey = $null
                $proxyArgs += @("--pirten-port", "$PirtenPort", "--pirten-upstream", $PirtenBaseUrl)
                $relayRoutes += @("--route", "/run/pirten-sock/pirten.sock=host.docker.internal:$PirtenPort")
            }

            if ($needTest) {
                if ([string]::IsNullOrWhiteSpace($TestApiBaseUrl)) {
                    Write-Fail "TestProvider=custom 时必须提供 -TestApiBaseUrl（HTTPS 地址）。"
                }
                $tKey = Resolve-TestSecret -Provider $TestProvider
                $env:TEST_HOST_API_KEY = $tKey
                $tKey = $null
                $proxyArgs += @("--test-port", "$TestApiPort", "--test-upstream", $TestApiBaseUrl)
                $relayRoutes += @("--route", "/run/pirten-sock/test_api.sock=host.docker.internal:$TestApiPort")
            }

            $logDir = Join-Path $script:RuntimeDir "logs"
            New-Item -ItemType Directory -Path $logDir -Force | Out-Null
            $keyOutLog = Join-Path $logDir ("key-proxy-" + $sessionId + ".out.log")
            $keyErrLog = Join-Path $logDir ("key-proxy-" + $sessionId + ".log")

            Write-Info "正在启动宿主机 127.0.0.1 内存密钥转发代理（绝不监听 0.0.0.0；审计日志：$keyErrLog）..."
            $keyProxyProc = Start-Process -FilePath $pythonExe -ArgumentList $proxyArgs -WindowStyle Hidden -RedirectStandardOutput $keyOutLog -RedirectStandardError $keyErrLog -PassThru
            if ($needPirten) { Wait-LocalProxyHealth -Port $PirtenPort }
            if ($needTest) { Wait-LocalProxyHealth -Port $TestApiPort }

            Remove-Item Env:PIRTEN_HOST_API_KEY -ErrorAction SilentlyContinue
            Remove-Item Env:TEST_HOST_API_KEY -ErrorAction SilentlyContinue
        }

        if ($needDownloadProxy) {
            $dlScript = Join-Path $script:RuntimeDir "host_download_proxy.py"
            if (-not (Test-Path -LiteralPath $dlScript)) { Write-Fail "缺少独立下载代理脚本：$dlScript" }

            $dlArgs = @($dlScript, "--port", "$DownloadPort", "--preset", $DownloadPreset)
            if (-not [string]::IsNullOrWhiteSpace($DownloadExtraDomains)) {
                $dlArgs += @("--extra-domains", $DownloadExtraDomains)
            }
            if ($DownloadFetchOnly.IsPresent) { $dlArgs += @("--fetch-only") }
            if ($AllowTunFakeIp.IsPresent) { $dlArgs += @("--allow-tun-fake-ip") }

            $logDir = Join-Path $script:RuntimeDir "logs"
            New-Item -ItemType Directory -Path $logDir -Force | Out-Null
            $dlOutLog = Join-Path $logDir ("download-proxy-" + $sessionId + ".out.log")
            $dlErrLog = Join-Path $logDir ("download-proxy-" + $sessionId + ".log")

            Write-Info "正在启动独立零密钥下载代理（127.0.0.1:$DownloadPort | preset=$DownloadPreset | 审计日志：$dlErrLog）..."
            $dlProxyProc = Start-Process -FilePath $pythonExe -ArgumentList $dlArgs -WindowStyle Hidden -RedirectStandardOutput $dlOutLog -RedirectStandardError $dlErrLog -PassThru
            Wait-LocalProxyHealth -Port $DownloadPort
            $relayRoutes += @("--route", "/run/pirten-sock/download.sock=host.docker.internal:$DownloadPort")
        }

        Write-Info "正在启动零密钥 Unix-Socket 中继容器 ($relayName)..."
        & docker volume create $sockVolume | Out-Null
        if ($LASTEXITCODE -ne 0) { Write-Fail "创建隔离 socket 卷失败。" }

        $relayArgs = @(
            "run", "-d", "--rm",
            "--name", $relayName,
            "--read-only",
            "--cap-drop=ALL",
            "--security-opt=no-new-privileges:true",
            "--pids-limit=64",
            "--memory=128m",
            "--user", "1000:1000",
            "--add-host", "host.docker.internal:host-gateway",
            "-v", ($sockVolume + ":/run/pirten-sock:rw"),
            "--entrypoint", "python3",
            $ImageName,
            "/opt/pirten-runtime/bridge.py", "relay"
        ) + $relayRoutes
        & docker @relayArgs | Out-Null
        if ($LASTEXITCODE -ne 0) { Write-Fail "启动中继容器失败。" }

        Start-Sleep -Milliseconds 600
    }

    $netLabel = if ($DirectNetwork) { "bridge直连联网" } else { "--network none" }
    $autoLabel = if ($AutoMode) { "FullAccess自动" } else { "按需确认" }
    $effortLabel = if ([string]::IsNullOrWhiteSpace($ReasoningEffort)) { "default" } else { $ReasoningEffort }
    Write-Info "启动隔离容器 ($sandboxName | 镜像 $targetSandboxImage)：$netLabel | --read-only | 非 root | 权限=$autoLabel | 思考=$effortLabel"
    $safeDataset = ""
    if (-not [string]::IsNullOrWhiteSpace($TestDataset)) {
        $safeDataset = Normalize-PathString $TestDataset
        Assert-SafeWorkspacePath $safeDataset
        if ($safeDataset.Equals($safeWorkspace, [System.StringComparison]::OrdinalIgnoreCase) -or
            $safeDataset.StartsWith(($safeWorkspace + "\"), [System.StringComparison]::OrdinalIgnoreCase) -or
            $safeWorkspace.StartsWith(($safeDataset + "\"), [System.StringComparison]::OrdinalIgnoreCase)) {
            Write-Fail "测试集目录不得与工作目录重叠：$safeDataset vs $safeWorkspace"
        }
        Write-Info "隔离挂载：$safeWorkspace -> /workspace:rw + $safeDataset -> /test-dataset:ro（只读，宿主机其他盘与资料库不可见）"
    } else {
        Write-Info "唯一代码挂载：$safeWorkspace -> /workspace:rw（宿主机其他盘、资料库、~/.ssh 均不可见）"
    }

    $hasExecCmd = (-not [string]::IsNullOrWhiteSpace($Command)) -or ($CommandArgs.Count -gt 0)
    $interactiveFlags = if ($hasExecCmd) { @("-i") } else { @("-it") }
    $workDirInContainer = if ($RuntimeImage -eq "parser") { "/workspace/document-parser" } else { "/workspace" }

    $sandboxArgs = @("run", "--rm") + $interactiveFlags + @("--name", $sandboxName)
    if (-not $DirectNetwork) {
        $sandboxArgs += @("--network", "none")
    }
    $sandboxArgs += @(
        "--read-only",
        "--tmpfs", "/tmp:rw,nosuid,nodev,size=512m",
        "--tmpfs", "/home/node:rw,nosuid,nodev,exec,uid=1000,gid=1000,mode=0700,size=512m",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges:true",
        "--pids-limit=256",
        "--user", "1000:1000",
        "-v", ($safeWorkspace + ":/workspace:rw"),
        "-w", $workDirInContainer,
        "-e", "HOME=/home/node",
        "-e", ("PIRTEN_TOOL=" + $Tool),
        "-e", ("PIRTEN_MODEL=" + $PirtenModel),
        "-e", ("TEST_LLM_MODEL=" + $TestModel),
        "-e", ("PIRTEN_LOCAL_PORT=" + $PirtenPort),
        "-e", ("TEST_LOCAL_PORT=" + $TestApiPort),
        "-e", ("DOWNLOAD_LOCAL_PORT=" + $DownloadPort),
        "-e", ("PIRTEN_DIRECT_NETWORK=" + $(if ($DirectNetwork) { "1" } else { "0" })),
        "-e", ("PIRTEN_DIRECT_BASE_URL=" + $PirtenBaseUrl),
        "-e", ("PIRTEN_AUTO_MODE=" + $(if ($AutoMode) { "1" } else { "0" })),
        "-e", ("PIRTEN_REASONING_EFFORT=" + $ReasoningEffort)
    ) + $directEnvArgs

    if (-not [string]::IsNullOrWhiteSpace($safeDataset)) {
        $sandboxArgs += @("-v", ($safeDataset + ":/test-dataset:ro"), "-e", "TEST_DATASET_DIR=/test-dataset")
    }
    if ($RuntimeImage -eq "parser") {
        $bridgeSrc = Join-Path $script:RuntimeDir "bridge.py"
        $entrySrc = Join-Path $script:RuntimeDir "sandbox-entrypoint.sh"
        $sandboxArgs += @(
            "-v", ($bridgeSrc + ":/opt/pirten-runtime/bridge.py:ro"),
            "-v", ($entrySrc + ":/opt/pirten-runtime/sandbox-entrypoint.sh:ro"),
            "--entrypoint", "bash"
        )
    }
    if ($needAnyRelay) {
        $sandboxArgs += @("-v", ($sockVolume + ":/run/pirten-sock:rw"))
    }
    $sandboxArgs += @($targetSandboxImage)
    if (-not [string]::IsNullOrWhiteSpace($safeDataset)) {
        $sandboxArgs += @("-v", ($safeDataset + ":/test-dataset:ro"), "-e", "TEST_DATASET_DIR=/test-dataset")
    }
    if ($RuntimeImage -eq "parser") {
        $sandboxArgs += @("/opt/pirten-runtime/sandbox-entrypoint.sh")
    }
    if (-not [string]::IsNullOrWhiteSpace($Command)) {
        $cmdB64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes(($Command -replace "`r`n", "`n")))
        $sandboxArgs += @("bash", "-lc", "printf %s $cmdB64 | base64 -d | bash -s")
    } elseif ($CommandArgs.Count -gt 0) {
        $sandboxArgs += $CommandArgs
    }

    & docker @sandboxArgs
    $exitCode = $LASTEXITCODE
} finally {
    if ($null -eq $prevPirtenHostKey) { Remove-Item Env:PIRTEN_HOST_API_KEY -ErrorAction SilentlyContinue } else { $env:PIRTEN_HOST_API_KEY = $prevPirtenHostKey }
    if ($null -eq $prevTestHostKey) { Remove-Item Env:TEST_HOST_API_KEY -ErrorAction SilentlyContinue } else { $env:TEST_HOST_API_KEY = $prevTestHostKey }
    if ($null -eq $prevDirectPirtenKey) { Remove-Item Env:PIRTEN_API_KEY -ErrorAction SilentlyContinue } else { $env:PIRTEN_API_KEY = $prevDirectPirtenKey }
    if ($null -eq $prevDirectLlmKey) { Remove-Item Env:LLM_API_KEY -ErrorAction SilentlyContinue } else { $env:LLM_API_KEY = $prevDirectLlmKey }
    & docker rm -f $sandboxName 2>$null | Out-Null
    & docker rm -f $relayName 2>$null | Out-Null
    & docker volume rm -f $sockVolume 2>$null | Out-Null
    if ($null -ne $keyProxyProc -and -not $keyProxyProc.HasExited) {
        Stop-Process -Id $keyProxyProc.Id -Force -ErrorAction SilentlyContinue
    }
    if ($null -ne $dlProxyProc -and -not $dlProxyProc.HasExited) {
        Stop-Process -Id $dlProxyProc.Id -Force -ErrorAction SilentlyContinue
    }
}

exit $exitCode
