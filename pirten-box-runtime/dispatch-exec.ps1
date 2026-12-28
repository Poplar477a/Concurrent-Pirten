<#
.SYNOPSIS
    Parallel Official `codex exec` Dispatcher for pirten-devbox (Supports 1..32 Conflict-Free Slots)
.DESCRIPTION
    Dispatches 1..32 concurrent official `codex exec` sessions inside pirten-devbox with full 5-layer isolation:
      - Separate git worktree (/workspace-wt/<slot>, branch wt/<slot>)
      - Separate CODEX_HOME (/root/.codex-wt/<slot>) with supports_websockets=false
      - Separate TMPDIR (/tmp/wt-<slot>)
      - --no-subagents, --dangerously-bypass-approvals-and-sandbox, --trust
      - Host DPAPI encrypted PIRTEN_API_KEY injected via `docker exec -e` (zero disk/inspect secrets)
      - Optional Turn-2 via `codex exec resume --last` when turn2_prompt is set in manifest
      - Live container RAM/PIDs telemetry and per-slot logs under E:\pirten-box-runtime\logs\
.EXAMPLE
    pwsh -NoProfile -File .\dispatch-exec.ps1 -ManifestPath E:\pirten-box-runtime\logs\pilot_manifest.json -MaxParallel 2
.EXAMPLE
    pwsh -NoProfile -File .\dispatch-exec.ps1 -ManifestPath E:\pirten-box-runtime\logs\wave_16.json -MaxParallel 16 -StaggerSeconds 2
#>
#requires -Version 7.0
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$ManifestPath,

    [ValidateRange(1, 32)]
    [int]$MaxParallel = 4,

    [ValidateRange(0, 30)]
    [int]$StaggerSeconds = 2,

    [string]$ContainerName = "pirten-devbox",

    [string]$RepoPath = "/workspace/document-parser",

    [string]$WorkspaceKey = "",

    [string]$BaseBranch = "v4-archive-pilot",

    [string]$PirtenModel = "gpt-6.3-astra",

    [string]$PirtenBaseUrl = "https://free.pirten.com/v1",

    [ValidateSet("low", "medium", "high", "ultra")]
    [string]$DefaultEffort = "high",

    [int]$TimeoutMinutes = 35,

    [switch]$ValidateOnly
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$script:RuntimeDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$script:SecretFile = Join-Path (Join-Path $script:RuntimeDir ".secrets") "pirten-pirten.dpapi"
$script:LogDir = Join-Path $script:RuntimeDir "logs"
New-Item -ItemType Directory -Path $script:LogDir -Force | Out-Null

function Write-Info { param([string]$Msg) Write-Host "[ExecDispatch] $Msg" -ForegroundColor Cyan }
function Write-Warn { param([string]$Msg) Write-Host "[ExecDispatch] $Msg" -ForegroundColor Yellow }

function Get-DpapiPirtenKey {
    if (-not [string]::IsNullOrWhiteSpace($env:PIRTEN_API_KEY)) {
        return $env:PIRTEN_API_KEY.Trim()
    }
    if (-not (Test-Path -LiteralPath $script:SecretFile -PathType Leaf)) {
        throw "未找到 DPAPI 持久化密钥文件：$script:SecretFile（请先运行 start-persistent-box.ps1 保存密钥）"
    }
    $enc = [System.IO.File]::ReadAllText($script:SecretFile, [System.Text.Encoding]::UTF8).Trim()
    $sec = ConvertTo-SecureString -String $enc
    $bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
    try {
        return ([System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)).Trim()
    } finally {
        [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
        $sec.Dispose()
    }
}

function Get-ContainerTelemetry {
    $out = & docker exec -u 0:0 $ContainerName python3 -c "import json
mem = {}
for ln in open('/proc/meminfo'):
    k, v = ln.split(':', 1)
    if k in ('MemTotal', 'MemAvailable'):
        mem[k] = round(int(v.strip().split()[0]) / 1024.0, 1)
pids_cur = int(open('/sys/fs/cgroup/pids.current').read().strip())
pids_max = open('/sys/fs/cgroup/pids.max').read().strip()
print(json.dumps({'mem_total_mib': mem.get('MemTotal', 0), 'mem_avail_mib': mem.get('MemAvailable', 0), 'pids_cur': pids_cur, 'pids_max': pids_max}))
"
    if ($LASTEXITCODE -ne 0) { throw "Failed to query container telemetry" }
    return (($out -join "`n") | ConvertFrom-Json)
}

function Stop-ContainerSlotProcesses {
    param(
        [string]$Container,
        [string]$Slot,
        [string]$WsKey
    )
    $codexHome = if ([string]::IsNullOrWhiteSpace($WsKey)) { "/root/.codex-wt/$Slot" } else { "/root/.codex-wt/$WsKey-$Slot" }
    $killPy = @"
import os, signal, time
target_slot = "$Slot"
target_home = "$codexHome"
me = os.getpid()
def find_pids():
    found = []
    for p in os.listdir('/proc'):
        if not p.isdigit():
            continue
        pid = int(p)
        if pid in (1, me):
            continue
        try:
            env = open(f'/proc/{pid}/environ', 'rb').read().split(b'\x00')
            env_map = {}
            for item in env:
                if b'=' in item:
                    k, v = item.split(b'=', 1)
                    env_map[k.decode('utf-8', 'ignore')] = v.decode('utf-8', 'ignore')
            if env_map.get('CODEX_HOME') == target_home and env_map.get('PIRTEN_SLOT') == target_slot:
                found.append(pid)
                continue
            cmd = open(f'/proc/{pid}/cmdline', 'rb').read().replace(b'\x00', b' ').decode('utf-8', 'ignore')
            if '/opt/pirten-runtime/exec_slot_runner.sh' in cmd and f' {target_slot} ' in cmd and (not '$WsKey' or cmd.strip().endswith(' $WsKey')):
                found.append(pid)
        except OSError:
            continue
    return sorted(set(found))
pids = find_pids()
for pid in pids:
    try: os.kill(pid, signal.SIGTERM)
    except OSError: pass
if pids:
    time.sleep(2.5)
    survivors = find_pids()
    for pid in survivors:
        try: os.kill(pid, signal.SIGKILL)
        except OSError: pass
    time.sleep(0.3)
    remaining = find_pids()
else:
    remaining = []
print(f"KILLED={len(pids)} REMAINING={len(remaining)}")
"@
    $b64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes(($killPy -replace "`r`n", "`n")))
    $res = & docker exec -u 0:0 $Container bash -lc "printf %s $b64 | base64 -d | python3 -" 2>&1
    Write-Warn ("容器内槽位 {0} 进程清理结果：{1}" -f $Slot, ($res -join ' '))
}

if (-not (Test-Path -LiteralPath $ManifestPath -PathType Leaf)) {
    throw "任务清单不存在：$ManifestPath"
}

$rawManifest = [System.IO.File]::ReadAllText($ManifestPath, [System.Text.Encoding]::UTF8)
$parsedManifest = $rawManifest | ConvertFrom-Json
[object[]]$tasks = @()
if ($parsedManifest -is [System.Array]) {
    $tasks = [object[]]$parsedManifest
} elseif ($null -ne $parsedManifest) {
    $tasks = [object[]]@($parsedManifest)
}
if ($tasks.Length -eq 0) { throw "任务清单为空：$ManifestPath" }

function Assert-ManifestCompliance {
    param([object[]]$Tasks)

    $violations = New-Object System.Collections.ArrayList
    $seenSlots = @{}
    $ownedFileMap = @{}
    $testBasenameMap = @{}
    $requiredPrefix = "工作节奏约定（防单会话撞顶）："
    $rootHubPattern = '^(pyproject\.toml|package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.toml|Cargo\.lock|go\.mod|go\.sum|AGENTS\.md|HANDOFF\.md)$'

    foreach ($t in $Tasks) {
        $slot = [string]$t.slot
        if ($slot -notmatch '^[a-zA-Z0-9_-]{1,32}$') {
            [void]$violations.Add("[$slot] 非法 slot 名称（必须匹配 ^[a-zA-Z0-9_-]{1,32}$）")
            continue
        }
        $slotLower = $slot.ToLowerInvariant()
        if ($seenSlots.ContainsKey($slotLower)) {
            [void]$violations.Add("[$slot] 清单存在重复 slot")
        }
        $seenSlots[$slotLower] = $true

        # 0. Optional/recommended owned_files cross-slot conflict gate
        if ($t.PSObject.Properties['owned_files'] -and $null -ne $t.owned_files) {
            [object[]]$ownedList = if ($t.owned_files -is [System.Array]) { [object[]]$t.owned_files } else { [object[]]@($t.owned_files) }
            foreach ($rawPath in $ownedList) {
                $norm = (([string]$rawPath).Trim() -replace '\\', '/')
                $norm = ($norm -replace '^(\./)+', '').TrimEnd('/')
                if ([string]::IsNullOrWhiteSpace($norm)) { continue }
                if ($norm -match '^/|^[A-Za-z]:|(^|/)\.\.(/|$)') {
                    [void]$violations.Add("[$slot] owned_files 包含非法绝对或穿越路径：$rawPath")
                    continue
                }
                if ([System.IO.Path]::GetFileName($norm) -match '(?i)^HANDOFF.*\.md$') {
                    [void]$violations.Add("[$slot] HANDOFF 文件必须保持未跟踪，严禁列入 owned_files：$norm")
                    continue
                }
                if ($Tasks.Length -gt 1 -and $norm -match "(?i)$rootHubPattern") {
                    [void]$violations.Add("[$slot] 多代理并发波次禁止直接修改根级共享枢纽/锁文件（$norm）：请在 Wave 0 基线或合并后单线程收口提交")
                }

                $normKey = $norm.ToLowerInvariant()
                foreach ($existingKey in @($ownedFileMap.Keys)) {
                    $otherSlot = $ownedFileMap[$existingKey]
                    if ($otherSlot -eq $slotLower) { continue }
                    if ($normKey -eq $existingKey -or $normKey.StartsWith($existingKey + '/') -or $existingKey.StartsWith($normKey + '/')) {
                        [void]$violations.Add("[$slot] 跨槽位文件所有权冲突：'$norm' 与槽位 [$otherSlot] 的 '$existingKey' 重叠")
                    }
                }
                if (-not $ownedFileMap.ContainsKey($normKey)) {
                    $ownedFileMap[$normKey] = $slotLower
                }

                $baseName = [System.IO.Path]::GetFileName($norm).ToLowerInvariant()
                if ($baseName -match '^(test_.*\.py|.*_test\.py|.*\.(test|spec)\.(ts|tsx|js|jsx))$') {
                    if ($testBasenameMap.ContainsKey($baseName) -and $testBasenameMap[$baseName].Slot -ne $slotLower) {
                        [void]$violations.Add("[$slot] 跨槽位测试文件名冲突：'$baseName' 已被槽位 [$($testBasenameMap[$baseName].Slot)] 占用（$($testBasenameMap[$baseName].Path)），合并后可能触发测试模块导入冲突")
                    } else {
                        $testBasenameMap[$baseName] = @{ Slot = $slotLower; Path = $norm }
                    }
                }
            }
        }

        # 1. estimated_turns range guard (if provided: must be 18..80)
        if ($t.PSObject.Properties['estimated_turns'] -and $null -ne $t.estimated_turns -and -not [string]::IsNullOrWhiteSpace([string]$t.estimated_turns)) {
            $est = 0
            if (-not [int]::TryParse([string]$t.estimated_turns, [ref]$est)) {
                [void]$violations.Add("[$slot] estimated_turns 必须是整数（当前值：$($t.estimated_turns)）")
            } elseif ($est -lt 18) {
                [void]$violations.Add("[$slot] 短任务禁止派遣：estimated_turns=$est < 18（Pirten 要求 15~100 轮真实编程会话，请合并微任务或本地直接处理）")
            } elseif ($est -gt 80) {
                [void]$violations.Add("[$slot] 超轮次风险禁止派遣：estimated_turns=$est > 80（请拆分为独立子任务，严禁逼近 100 轮上限）")
            }
        }

        # 2. Mandatory fixed prefix check
        $prompt = if ($t.PSObject.Properties['prompt'] -and $null -ne $t.prompt) { [string]$t.prompt } else { "" }
        $trimmed = $prompt.TrimStart()
        if (-not $trimmed.StartsWith($requiredPrefix)) {
            [void]$violations.Add("[$slot] 缺少强制固定前缀：prompt 必须以 '$requiredPrefix' 开头")
            continue
        }

        $headerWindow = if ($trimmed.Length -gt 1000) { $trimmed.Substring(0, 1000) } else { $trimmed }
        $requiredClauses = @(
            @{ Pattern = '18[~～\-]80'; Label = '18~80 轮次约束' },
            @{ Pattern = '不允许开子代理'; Label = '不允许开子代理' },
            @{ Pattern = '60[~～\-]75'; Label = '60~75 轮收尾交接约定' },
            @{ Pattern = 'HANDOFF'; Label = 'HANDOFF 交接文件约定' },
            @{ Pattern = '必须阅读'; Label = '必须阅读 HANDOFF 约定' }
        )
        foreach ($rc in $requiredClauses) {
            if ($headerWindow -notmatch $rc.Pattern) {
                [void]$violations.Add("[$slot] 强制前缀不完整：缺少 '$($rc.Label)'")
            }
        }

        # 3. Short-task substance & closed-loop gate (inspect task body after mandatory header)
        $lines = $trimmed -split "`r?`n"
        $bodyLines = New-Object System.Collections.ArrayList
        $inHeader = $true
        $sawReadHandoff = $false
        foreach ($ln in $lines) {
            if ($inHeader) {
                if ($ln -match '必须阅读') {
                    $sawReadHandoff = $true
                    continue
                }
                if ($sawReadHandoff -and ($ln -match '^\s*$')) {
                    $inHeader = $false
                    continue
                }
                if ($sawReadHandoff -and ($ln -match '^\s*[1-3]\.\s')) {
                    $inHeader = $false
                    [void]$bodyLines.Add($ln)
                    continue
                }
                if ($ln -match '^\s*(工作节奏约定（防单会话撞顶）：|[1-5]\.\s|-\s|$)') {
                    continue
                }
                $inHeader = $false
            }
            [void]$bodyLines.Add($ln)
        }
        $taskBody = ($bodyLines -join "`n").Trim()
        $bodyNoWsLen = ($taskBody -replace '\s+', '').Length
        if ($bodyNoWsLen -lt 160) {
            [void]$violations.Add("[$slot] 短任务禁止派遣：去除固定前缀后任务正文仅 $bodyNoWsLen 有效字符（要求 >= 160 字符，且包含完整实现+测试+提交闭环；请合并微任务或本地直接处理）")
        }
        if ($taskBody -notmatch '(?i)(pytest|unittest|单元测试|测试|验收|验证)') {
            [void]$violations.Add("[$slot] 短任务/不完整任务禁止派遣：任务正文缺少明确的测试或验证要求（如 pytest / 单元测试）")
        }
        if ($taskBody -notmatch '(?i)(git\s+commit|\bcommit\b|提交|专属文件|独占)') {
            [void]$violations.Add("[$slot] 任务边界不完整禁止派遣：任务正文缺少独占文件范围或 scoped git commit 要求")
        }

        # 4. Static secret-literal leak guard (real key shapes only; allows negative rule docs like 'sk-...')
        $secretPatterns = @(
            'sk-[A-Za-z0-9]{16,}',
            'AKIA[0-9A-Z]{16}',
            'ghp_[A-Za-z0-9]{20,}',
            '-----BEGIN [A-Z ]*PRIVATE KEY-----'
        )
        foreach ($sp in $secretPatterns) {
            if ($prompt -match $sp) {
                [void]$violations.Add("[$slot] 提示词命中疑似明文凭据模式（$sp），已拦截以防 Pirten 判不合格")
            }
        }
    }

    if ($violations.Count -gt 0) {
        $msg = "任务清单合规预检未通过（共 $($violations.Count) 项违规，已中止派发）：`n - " + ($violations -join "`n - ")
        throw $msg
    }
}

$effectiveWsKey = $WorkspaceKey.Trim()
if ([string]::IsNullOrWhiteSpace($effectiveWsKey) -and $RepoPath -ne "/workspace/document-parser") {
    $leaf = ($RepoPath.TrimEnd('/') -split '/')[-1]
    $effectiveWsKey = ($leaf -replace '[^a-zA-Z0-9_-]', '-').ToLowerInvariant()
    if ($effectiveWsKey.Length -gt 32) { $effectiveWsKey = $effectiveWsKey.Substring(0, 32) }
}
if (-not [string]::IsNullOrWhiteSpace($effectiveWsKey) -and $effectiveWsKey -notmatch '^[a-zA-Z0-9_-]{1,32}$') {
    throw "非法 WorkspaceKey：$effectiveWsKey（必须匹配 ^[a-zA-Z0-9_-]{1,32}$）"
}

Assert-ManifestCompliance -Tasks $tasks
Write-Info ("清单合规预检通过：{0} 个槽位均满足强制前缀、非短任务闭环、跨槽位零冲突与安全门禁（repo={1}, ws_key={2}）。" -f $tasks.Length, $RepoPath, $(if ($effectiveWsKey) { $effectiveWsKey } else { "<default>" }))
if ($ValidateOnly) {
    return
}

# Verify workspace git bootstrap commit & clean base tree before fanning out worktrees
# Base64-encoded so Windows PowerShell 5.1 never strips double quotes inside bash `[ -n "$dirty" ]`
$repoCheckScript = @"
set -euo pipefail
test -d '$RepoPath'
git -C '$RepoPath' rev-parse --is-inside-work-tree >/dev/null
git -C '$RepoPath' rev-parse --verify '$BaseBranch' >/dev/null
dirty=`$(git -C '$RepoPath' status --porcelain)
if [ -n "`$dirty" ]; then
  echo 'DIRTY_BASE_TREE'
  printf '%s\n' "`$dirty"
  exit 2
fi
"@
$repoCheckB64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes(($repoCheckScript -replace "`r`n", "`n")))
$repoCheckOut = & docker exec -u 0:0 $ContainerName bash -lc "printf %s $repoCheckB64 | base64 -d | bash -s" 2>&1
if ($LASTEXITCODE -ne 0) {
    throw "工作区基线预检失败（repo=$RepoPath, base=$BaseBranch）：新建工作区必须先完成 git init、共享骨架与 .gitignore 基线提交并保持主工作树干净，才允许并发派生 worktree。详情：$($repoCheckOut -join ' ')"
}

# Verify mandatory isolation-zone Codex rules & session-handoff skill exist inside container
$runtimeCheckOut = & docker exec -u 0:0 $ContainerName bash -lc "test -s /opt/pirten-runtime/codex-AGENTS.md && test -s /opt/pirten-runtime/skills/session-handoff/SKILL.md && test -s /opt/pirten-runtime/check_calls.py" 2>&1
if ($LASTEXITCODE -ne 0) {
    throw "隔离区 Codex 强制规则缺失：请先同步 codex-AGENTS.md、skills/session-handoff/SKILL.md 和 check_calls.py 到 ${ContainerName}:/opt/pirten-runtime/（严禁在缺少强制 78~80 轮 / 250K 交接规则时拉起会话）。"
}

$preTel = Get-ContainerTelemetry
Write-Info ("启动前容器资源：MemAvail={0}/{1} MiB | PIDs={2}/{3} | 待派发任务数={4} | 最大并发={5}" -f `
    $preTel.mem_avail_mib, $preTel.mem_total_mib, $preTel.pids_cur, $preTel.pids_max, $tasks.Count, $MaxParallel)

$pirtenKey = Get-DpapiPirtenKey
$prevKey = $env:PIRTEN_API_KEY
$env:PIRTEN_API_KEY = $pirtenKey
$pirtenKey = $null

$runStamp = Get-Date -Format "yyyyMMdd-HHmmss"
$runnerScript = @'
#!/usr/bin/env bash
set -euo pipefail
umask 077

SLOT="$1"
EFFORT="$2"
BASE_BRANCH="$3"
MODEL="$4"
BASE_URL="$5"
REPO_PATH="${6:-/workspace/document-parser}"
WS_KEY="${7:-}"

if [ -n "$WS_KEY" ]; then
  WT_BASE="/workspace-wt/${WS_KEY}"
  WT_DIR="${WT_BASE}/${SLOT}"
  BRANCH="wt/${WS_KEY}/${SLOT}"
  export TMPDIR="/tmp/wt-${WS_KEY}-${SLOT}"
  export CODEX_HOME="/root/.codex-wt/${WS_KEY}-${SLOT}"
else
  WT_BASE="/workspace-wt"
  WT_DIR="${WT_BASE}/${SLOT}"
  BRANCH="wt/${SLOT}"
  export TMPDIR="/tmp/wt-${SLOT}"
  export CODEX_HOME="/root/.codex-wt/${SLOT}"
fi
export HOME="/root"
export PIRTEN_SLOT="${SLOT}"
export OPENBLAS_NUM_THREADS=1
export OMP_NUM_THREADS=1
export TEST_DATASET_DIR="/test-dataset"

mkdir -p "$WT_BASE" "$TMPDIR" "$CODEX_HOME" "$CODEX_HOME/skills/session-handoff"
if [ ! -s /opt/pirten-runtime/codex-AGENTS.md ] || [ ! -s /opt/pirten-runtime/skills/session-handoff/SKILL.md ]; then
  echo "[ExecSlot:${SLOT}] ABORT: mandatory codex-AGENTS.md or session-handoff/SKILL.md missing in /opt/pirten-runtime/" >&2
  exit 3
fi
cp -f /opt/pirten-runtime/codex-AGENTS.md "$CODEX_HOME/AGENTS.md"
cp -f /opt/pirten-runtime/skills/session-handoff/SKILL.md "$CODEX_HOME/skills/session-handoff/SKILL.md"

# Anti-empty-session hard guard: never invoke `codex exec` with empty or whitespace-only prompt
if [ ! -s "$TMPDIR/prompt_t1.txt" ] || ! grep -q '[^[:space:]]' "$TMPDIR/prompt_t1.txt"; then
  echo "[ExecSlot:${SLOT}] ABORT: prompt_t1.txt is missing or empty; refusing to create an empty Codex session." >&2
  exit 4
fi

if [ ! -e "$WT_DIR/.git" ]; then
  if git -C "$REPO_PATH" show-ref --verify --quiet "refs/heads/$BRANCH"; then
    git -C "$REPO_PATH" worktree add "$WT_DIR" "$BRANCH"
  else
    git -C "$REPO_PATH" worktree add -b "$BRANCH" "$WT_DIR" "$BASE_BRANCH"
  fi
fi

cat > "$CODEX_HOME/config.toml" <<EOF
model = "${MODEL}"
model_provider = "pirten"
model_reasoning_effort = "${EFFORT}"
model_reasoning_summary = "detailed"
approval_policy = "never"
sandbox_mode = "danger-full-access"

[model_providers.pirten]
name = "Pirten"
base_url = "${BASE_URL}"
wire_api = "responses"
supports_websockets = false
env_key = "PIRTEN_API_KEY"
EOF

export OPENAI_API_KEY="$PIRTEN_API_KEY"
export OPENAI_BASE_URL="$BASE_URL"

cd "$WT_DIR"
echo "[ExecSlot:${SLOT}] Starting Turn 1 (branch=${BRANCH}, effort=${EFFORT}, model=${MODEL})..."
codex exec \
  --dangerously-bypass-approvals-and-sandbox \
  --no-subagents \
  --trust \
  --effort "$EFFORT" \
  --reasoning-summary detailed \
  -o "$TMPDIR/last_message_t1.txt" \
  - < "$TMPDIR/prompt_t1.txt"

if [ -s "$TMPDIR/prompt_t2.txt" ] && grep -q '[^[:space:]]' "$TMPDIR/prompt_t2.txt"; then
  CALLS_LINE="$(PIRTEN_SLOT="$SLOT" CODEX_HOME="$CODEX_HOME" python3 /opt/pirten-runtime/check_calls.py || true)"
  echo "[ExecSlot:${SLOT}] Post-Turn-1 telemetry: ${CALLS_LINE}"
  CALLS_NUM="$(printf '%s' "$CALLS_LINE" | sed -n 's/.*API_CALLS=\([0-9][0-9]*\).*/\1/p')"
  if [ -n "$CALLS_NUM" ] && [ "$CALLS_NUM" -lt 72 ]; then
    echo "[ExecSlot:${SLOT}] Starting Turn 2 via codex exec resume --last..."
    codex exec resume --last \
      --dangerously-bypass-approvals-and-sandbox \
      --effort "$EFFORT" \
      --reasoning-summary detailed \
      -o "$TMPDIR/last_message_t2.txt" \
      - < "$TMPDIR/prompt_t2.txt"
  else
    echo "[ExecSlot:${SLOT}] Skipping Turn 2 because API_CALLS=${CALLS_NUM:-unknown} >= 72."
  fi
fi

echo "[ExecSlot:${SLOT}] Final telemetry:"
PIRTEN_SLOT="$SLOT" CODEX_HOME="$CODEX_HOME" python3 /opt/pirten-runtime/check_calls.py || true
git -C "$WT_DIR" status --short --branch
git -C "$WT_DIR" log -n 2 --oneline
'@

try {
    # Stage runner script once inside pirten-devbox
    $runnerB64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes(($runnerScript -replace "`r`n", "`n")))
    & docker exec -u 0:0 $ContainerName bash -lc "printf %s $runnerB64 | base64 -d > /opt/pirten-runtime/exec_slot_runner.sh && chmod 0555 /opt/pirten-runtime/exec_slot_runner.sh && bash -n /opt/pirten-runtime/exec_slot_runner.sh"
    if ($LASTEXITCODE -ne 0) { throw "Failed to install exec_slot_runner.sh" }

    # Stage prompts & optional handoff files into each slot's TMPDIR / worktree before launching
    $queue = New-Object System.Collections.Queue
    foreach ($t in $tasks) {
        $slot = ([string]$t.slot).ToLowerInvariant()
        $effort = if ($t.PSObject.Properties['effort'] -and -not [string]::IsNullOrWhiteSpace([string]$t.effort)) { [string]$t.effort } else { $DefaultEffort }
        $p1 = [string]$t.prompt
        $p2 = if ($t.PSObject.Properties['turn2_prompt'] -and -not [string]::IsNullOrWhiteSpace([string]$t.turn2_prompt)) { [string]$t.turn2_prompt } else { "" }
        $handoff = if ($t.PSObject.Properties['handoff'] -and -not [string]::IsNullOrWhiteSpace([string]$t.handoff)) { [string]$t.handoff } else { "" }

        $p1B64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes(($p1 -replace "`r`n", "`n")))
        $p2B64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes(($p2 -replace "`r`n", "`n")))
        $hB64  = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes(($handoff -replace "`r`n", "`n")))

        $slotTmp = if ($effectiveWsKey) { "/tmp/wt-$effectiveWsKey-$slot" } else { "/tmp/wt-$slot" }
        $slotWtBase = if ($effectiveWsKey) { "/workspace-wt/$effectiveWsKey" } else { "/workspace-wt" }
        $slotWtDir = "$slotWtBase/$slot"
        $slotBranch = if ($effectiveWsKey) { "wt/$effectiveWsKey/$slot" } else { "wt/$slot" }

        $stageCmd = "set -euo pipefail; mkdir -p '$slotTmp' '$slotWtBase'; printf %s '$p1B64' | base64 -d > '$slotTmp/prompt_t1.txt'; printf %s '$p2B64' | base64 -d > '$slotTmp/prompt_t2.txt'"
        if (-not [string]::IsNullOrWhiteSpace($handoff)) {
            $stageCmd += "; mkdir -p '$slotWtDir'; if [ ! -e '$slotWtDir/.git' ]; then if git -C '$RepoPath' show-ref --verify --quiet 'refs/heads/$slotBranch'; then git -C '$RepoPath' worktree add '$slotWtDir' '$slotBranch'; else git -C '$RepoPath' worktree add -b '$slotBranch' '$slotWtDir' '$BaseBranch'; fi; fi; printf %s '$hB64' | base64 -d > '$slotWtDir/HANDOFF-$slot.md'"
        }
        $stageB64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($stageCmd))
        & docker exec -u 0:0 $ContainerName bash -lc "printf %s $stageB64 | base64 -d | bash -s"
        if ($LASTEXITCODE -ne 0) { throw "Failed to stage slot $slot" }

        $queue.Enqueue([pscustomobject]@{
            Slot   = $slot
            Effort = $effort
            OutLog = Join-Path $script:LogDir ("exec-{0}-{1}.out.log" -f $slot, $runStamp)
            ErrLog = Join-Path $script:LogDir ("exec-{0}-{1}.err.log" -f $slot, $runStamp)
        })
    }

    $running = New-Object System.Collections.ArrayList
    $finished = New-Object System.Collections.ArrayList
    $peakPids = $preTel.pids_cur
    $minAvailMem = $preTel.mem_avail_mib

    while (($queue.Count -gt 0) -or ($running.Count -gt 0)) {
        while (($queue.Count -gt 0) -and ($running.Count -lt $MaxParallel)) {
            $item = $queue.Dequeue()
            Write-Info ("拉起槽位 {0} (effort={1}) -> 日志：{2}" -f $item.Slot, $item.Effort, $item.OutLog)
            $argsList = @(
                "exec", "-u", "0:0",
                "-e", "PIRTEN_API_KEY",
                $ContainerName,
                "/opt/pirten-runtime/exec_slot_runner.sh",
                $item.Slot, $item.Effort, $BaseBranch, $PirtenModel, $PirtenBaseUrl, $RepoPath, $effectiveWsKey
            )
            $proc = Start-Process -FilePath "docker" -ArgumentList $argsList -NoNewWindow -RedirectStandardOutput $item.OutLog -RedirectStandardError $item.ErrLog -PassThru
            $null = $proc.Handle
            [void]$running.Add([pscustomobject]@{
                Slot      = $item.Slot
                Effort    = $item.Effort
                OutLog    = $item.OutLog
                ErrLog    = $item.ErrLog
                Proc      = $proc
                StartedAt = Get-Date
            })
            if ($StaggerSeconds -gt 0 -and $queue.Count -gt 0 -and $running.Count -lt $MaxParallel) {
                Start-Sleep -Seconds $StaggerSeconds
            }
        }

        Start-Sleep -Seconds 3
        $tel = Get-ContainerTelemetry
        if ($tel.pids_cur -gt $peakPids) { $peakPids = $tel.pids_cur }
        if ($tel.mem_avail_mib -lt $minAvailMem) { $minAvailMem = $tel.mem_avail_mib }

        for ($i = $running.Count - 1; $i -ge 0; $i--) {
            $r = $running[$i]
            if ($r.Proc.HasExited) {
                $r.Proc.WaitForExit()
                $dur = [math]::Round(((Get-Date) - $r.StartedAt).TotalSeconds, 1)
                $ec = [int]$r.Proc.ExitCode
                Write-Info ("槽位 {0} 已结束：exit={1} | 耗时={2}s | 当前 MemAvail={3} MiB | PIDs={4}" -f $r.Slot, $ec, $dur, $tel.mem_avail_mib, $tel.pids_cur)
                [void]$finished.Add([pscustomobject]@{
                    slot       = $r.Slot
                    effort     = $r.Effort
                    exit_code  = $ec
                    duration_s = $dur
                    out_log    = $r.OutLog
                    err_log    = $r.ErrLog
                })
                $running.RemoveAt($i)
            } elseif ((Get-Date) -gt $r.StartedAt.AddMinutes($TimeoutMinutes)) {
                Write-Warn ("槽位 {0} 独立运行超时 ({1} min)，正在清理容器内进程树并终止宿主客户端。" -f $r.Slot, $TimeoutMinutes)
                Stop-ContainerSlotProcesses -Container $ContainerName -Slot $r.Slot -WsKey $effectiveWsKey
                Stop-Process -Id $r.Proc.Id -Force -ErrorAction SilentlyContinue
                [void]$finished.Add([pscustomobject]@{
                    slot       = $r.Slot
                    effort     = $r.Effort
                    exit_code  = 124
                    duration_s = [math]::Round(((Get-Date) - $r.StartedAt).TotalSeconds, 1)
                    out_log    = $r.OutLog
                    err_log    = $r.ErrLog
                })
                $running.RemoveAt($i)
            }
        }
    }

    $summary = [pscustomobject]@{
        run_stamp         = $runStamp
        timeout_minutes   = $TimeoutMinutes
        max_parallel      = $MaxParallel
        repo_path         = $RepoPath
        workspace_key     = $effectiveWsKey
        total_slots       = $finished.Count
        succeeded         = (@($finished | Where-Object { $_.exit_code -eq 0 })).Count
        failed            = (@($finished | Where-Object { $_.exit_code -ne 0 })).Count
        pre_mem_avail_mb = $preTel.mem_avail_mib
        min_mem_avail_mb = $minAvailMem
        peak_mem_delta_mb = [math]::Round(($preTel.mem_avail_mib - $minAvailMem), 1)
        pre_pids         = $preTel.pids_cur
        peak_pids        = $peakPids
        peak_pids_delta  = ($peakPids - $preTel.pids_cur)
        results          = @($finished)
    }
    $summaryPath = Join-Path $script:LogDir ("exec-summary-{0}.json" -f $runStamp)
    $summaryJson = $summary | ConvertTo-Json -Depth 5
    [System.IO.File]::WriteAllText($summaryPath, $summaryJson, (New-Object System.Text.UTF8Encoding($false)))
    Write-Info ("汇总报告已写入：$summaryPath")
    Write-Output $summaryJson
} finally {
    if ($null -eq $prevKey) { Remove-Item Env:PIRTEN_API_KEY -ErrorAction SilentlyContinue } else { $env:PIRTEN_API_KEY = $prevKey }
}
