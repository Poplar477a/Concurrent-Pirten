<#
.SYNOPSIS
    Pirten Parallel Codex Slot Supervisor (5-Layer Zero-Conflict Orchestrator & Dashboard)
.DESCRIPTION
    Manages and monitors parallel git worktree slots inside pirten-devbox:
      - init    : Creates isolated worktrees (/workspace-wt/task-a..d), CODEX_HOME, TMPDIR,
                  and per-slot HANDOFF-<slot>.md with strict file ownership boundaries.
      - status  : Inspects active processes, session turn/call counts, commits, dirty files,
                  handoff status, and cross-slot file overlap conflicts (use -Json for agents).
      - prompts : Prints ready-to-paste launch commands and Turn-1 prompts for each slot.
      - cleanup : Safely removes a merged worktree slot (-Slot <name>).
.EXAMPLE
    .\supervise-slots.ps1 -Action init
.EXAMPLE
    .\supervise-slots.ps1 -Action status
.EXAMPLE
    .\supervise-slots.ps1 -Action status -Json
.EXAMPLE
    .\supervise-slots.ps1 -Action prompts
.EXAMPLE
    .\supervise-slots.ps1 -Action cleanup -Slot task-a
#>
[CmdletBinding()]
param(
    [ValidateSet("status", "init", "prompts", "cleanup")]
    [string]$Action = "status",

    [string]$ContainerName = "pirten-devbox",

    [string]$Slot = "",

    [switch]$Json
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Invoke-ContainerPython {
    param([string]$PythonCode, [string[]]$ArgsList = @())
    $b64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes(($PythonCode -replace "`r`n", "`n")))
    $dockerArgs = @("exec", "-u", "0:0", $ContainerName, "python3", "-c", "import base64,sys; exec(compile(base64.b64decode('$b64').decode('utf-8'), '<supervisor>', 'exec'))") + $ArgsList
    $out = & docker @dockerArgs
    if ($LASTEXITCODE -ne 0) {
        throw "Container supervisor command failed with exit code $LASTEXITCODE"
    }
    return $out
}

$statusPy = @'
import glob
import json
import os
import subprocess
import sys
import time
from pathlib import Path

BASE_REPO = "/workspace/document-parser"
BASE_BRANCH = "v4-archive-pilot"
WT_ROOT = Path("/workspace-wt")
CODEX_WT_ROOT = Path("/root/.codex-wt")


def run_git(cwd: str, *args: str) -> str:
    proc = subprocess.run(
        ["git", "-C", cwd, *args],
        capture_output=True,
        text=True,
        check=False,
    )
    return proc.stdout.rstrip("\r\n")


def active_codex_by_slot() -> dict[str, list[dict]]:
    result: dict[str, list[dict]] = {}
    for p in glob.glob("/proc/[0-9]*"):
        pid = os.path.basename(p)
        try:
            cmd = Path(p, "cmdline").read_bytes().replace(b"\x00", b" ").decode("utf-8", "ignore").strip()
            if "codex" not in cmd:
                continue
            env_raw = Path(p, "environ").read_bytes().split(b"\x00")
            slot = ""
            for item in env_raw:
                if item.startswith(b"PIRTEN_SLOT="):
                    slot = item.split(b"=", 1)[1].decode("utf-8", "ignore").strip()
                    break
            if not slot:
                try:
                    cwd = os.readlink(os.path.join(p, "cwd"))
                    if cwd.startswith("/workspace-wt/"):
                        slot = cwd.split("/")[2]
                except OSError:
                    pass
            if slot:
                is_tui = ("app-server" not in cmd) and ("code-mode-host" not in cmd)
                result.setdefault(slot, []).append({"pid": int(pid), "tui": is_tui})
        except OSError:
            continue
    return result


def inspect_latest_session(slot: str) -> dict:
    sdir = CODEX_WT_ROOT / slot / "sessions"
    if not sdir.is_dir():
        return {"exists": False, "user_turns": 0, "calls": 0, "age_min": None, "working": False}
    files = sorted(sdir.rglob("*.jsonl"), key=lambda f: f.stat().st_mtime, reverse=True)
    if not files:
        return {"exists": False, "user_turns": 0, "calls": 0, "age_min": None, "working": False}
    latest = files[0]
    user_turns = 0
    completed_turns = 0
    api_calls = 0
    tool_calls = 0
    try:
        with latest.open("r", encoding="utf-8", errors="ignore") as fh:
            for line in fh:
                line = line.strip()
                if not line:
                    continue
                try:
                    obj = json.loads(line)
                except Exception:
                    continue
                t = obj.get("type", "")
                payload = obj.get("payload") if isinstance(obj.get("payload"), dict) else {}
                ptype = payload.get("type", "")
                if t == "event_msg" and ptype == "task_started":
                    user_turns += 1
                elif t == "event_msg" and ptype in ("task_complete", "turn_aborted"):
                    completed_turns += 1
                elif t == "token_usage_record":
                    api_calls += 1
                elif t == "response_item" and ptype in ("function_call", "custom_tool_call", "local_shell_call"):
                    tool_calls += 1
    except OSError:
        pass
    calls = api_calls if api_calls > 0 else tool_calls
    age_min = round((time.time() - latest.stat().st_mtime) / 60.0, 1)
    return {
        "exists": True,
        "file": latest.name,
        "user_turns": user_turns,
        "calls": calls,
        "working": user_turns > completed_turns,
        "age_min": age_min,
    }


def main() -> None:
    procs = active_codex_by_slot()
    slots = []
    file_owners: dict[str, list[str]] = {}
    if WT_ROOT.is_dir():
        for entry in sorted(WT_ROOT.iterdir()):
            if not entry.is_dir() or not (entry / ".git").exists():
                continue
            slot = entry.name
            cwd = str(entry)
            branch = run_git(cwd, "rev-parse", "--abbrev-ref", "HEAD")
            head = run_git(cwd, "rev-parse", "--short", "HEAD")
            ahead_raw = run_git(cwd, "rev-list", "--count", f"{BASE_BRANCH}..HEAD")
            commits_ahead = int(ahead_raw) if ahead_raw.isdigit() else 0

            status_lines = [ln for ln in run_git(cwd, "status", "--porcelain").splitlines() if ln.strip()]
            dirty_files = []
            for ln in status_lines:
                rel = ln[3:].strip().strip('"')
                if rel != f"HANDOFF-{slot}.md":
                    dirty_files.append(rel)

            committed_diff = [
                f for f in run_git(cwd, "diff", "--name-only", f"{BASE_BRANCH}...HEAD").splitlines()
                if f.strip() and f.strip() != f"HANDOFF-{slot}.md"
            ]
            touched = sorted(set(committed_diff) | set(dirty_files))
            for f in touched:
                file_owners.setdefault(f, []).append(slot)

            handoff_path = entry / f"HANDOFF-{slot}.md"
            handoff_info = {
                "exists": handoff_path.is_file(),
                "bytes": handoff_path.stat().st_size if handoff_path.is_file() else 0,
                "age_min": round((time.time() - handoff_path.stat().st_mtime) / 60.0, 1) if handoff_path.is_file() else None,
            }
            sess = inspect_latest_session(slot)
            slot_procs = procs.get(slot, [])
            tui_alive = any(x["tui"] for x in slot_procs)

            alerts = []
            if sess["calls"] >= 75:
                alerts.append("APPROACHING_80_HANDOFF")
            elif (not sess["working"]) and (commits_ahead > 0 or len(dirty_files) > 0):
                alerts.append("DONE_READY_AUDIT")
            elif (not tui_alive) and sess["exists"] and 0 < sess["calls"] < 15:
                alerts.append("SHORT_SESSION_LT15")

            slots.append({
                "slot": slot,
                "branch": branch,
                "head": head,
                "commits_ahead": commits_ahead,
                "tui_alive": tui_alive,
                "working": sess["working"],
                "proc_count": len(slot_procs),
                "user_turns": sess["user_turns"],
                "calls": sess["calls"],
                "session_age_min": sess["age_min"],
                "dirty_count": len(dirty_files),
                "touched_files": touched,
                "handoff": handoff_info,
                "alerts": alerts,
            })

    overlaps = {f: owners for f, owners in sorted(file_owners.items()) if len(owners) > 1}
    base_head = run_git(BASE_REPO, "rev-parse", "--short", BASE_BRANCH)
    print(json.dumps({
        "base_branch": BASE_BRANCH,
        "base_head": base_head,
        "slot_count": len(slots),
        "overlaps": overlaps,
        "slots": slots,
    }, ensure_ascii=False, indent=2))


main()
'@

$initPy = @'
import os
import shutil
import subprocess
from pathlib import Path

BASE_REPO = "/workspace/document-parser"
BASE_BRANCH = "v4-archive-pilot"
WT_ROOT = Path("/workspace-wt")
CODEX_WT_ROOT = Path("/root/.codex-wt")
AGENTS_TEMPLATE = Path("/opt/pirten-runtime/codex-AGENTS.md")
HANDOFF_SKILL_TEMPLATE = Path("/opt/pirten-runtime/skills/session-handoff/SKILL.md")

SLOTS = {
    "task-a": {
        "title": "Task A: /test-dataset 5.55 GiB 全量普查与真实多格式边界压测",
        "effort": "high",
        "owned": [
            "core/ingest/census_summary.py",
            "core/ingest/pdf_stream.py",
            "core/cli/commands/scan.py",
            "tests/core/ingest/test_census_summary.py",
            "tests/core/ingest/test_pdf_stream.py",
            "docs/v4/notes/task-a-census.md",
        ],
        "body": """## 1. 本槽位目标与验收标准
- 对只读挂载的 `/test-dataset`（5.55 GiB，570 份真实多格式样本）运行真实普查：
  `DIP_FTS_SHARDS=8 "$PY" -B -m core.cli scan --census /test-dataset --census-summary --report-json "$TMPDIR/test_dataset_census.json"`
- 核实 22 种真实格式分类、去重、PDF 采样页面路由分布、VBA 宏拒绝与 188 MB 超大图守卫命中、普查总耗时与峰值 RSS。
- 若发现真实文件触发的分类/流式探测/编码/错误处理 bug，用 TDD（先写脱敏复现单测再修复）闭环。
- 将实测汇总（不含原书敏感正文）写入独占笔记 `docs/v4/notes/task-a-census.md`，不要改写共享 `docs/v4/V4_121GiB_capacity_review.md`。

## 2. 独占修改边界（严禁越界改其他槽位文件）
- 仅允许修改：`core/ingest/census_summary.py`、`core/ingest/pdf_stream.py`、`core/cli/commands/scan.py` 及对应单测 + `docs/v4/notes/task-a-census.md` + 本文件 `HANDOFF-task-a.md`。
- 严禁修改：`page_triage.py`、`local_visual_cards.py`、`structured_content.py`、`v4_retriever.py`、`benchmark/observability/*`、`format_sandbox.py`、公共 `/workspace/HANDOFF.md`。

## 3. 硬约束
- `/test-dataset` 严格只读；所有临时报告/数据库必须写到 `$TMPDIR`（`/tmp/wt-task-a`）。
- 严禁执行 `env`/`printenv`/打印 `os.environ`（防密钥泄露判不合格）。
- 完成后在 `wt/task-a` 分支跑通对应 pytest 并 `git commit`，然后更新 `HANDOFF-task-a.md`。
""",
    },
    "task-b": {
        "title": "Task B: 《大地巡旅》精准图文切分与图文索引能力强化",
        "effort": "ultra",
        "owned": [
            "core/ingest/page_triage.py",
            "core/ingest/local_visual_cards.py",
            "core/layout/structured_content.py",
            "core/retrieval/v4_retriever.py",
            "tests/core/ingest/test_m2_t1_page_routing.py",
            "tests/core/layout/test_m2_t6_structured_content.py",
            "tests/core/retrieval/test_m2_ac27_vertical_retrieval.py",
            "docs/v4/notes/task-b-dadi-layout.md",
        ],
        "body": """## 1. 本槽位目标与验收标准
以 `/test-dataset` 内 3 个版本的《大地巡旅》为标杆（严禁修改原件或提交原书内容）：
- 无压缩原版（569.88 MB）：`/test-dataset/14_经济管理、人文社科与综合/游戏设定、艺术与科幻/大地巡旅  《明日方舟》官方世界观设定集(无压缩版) (E.E.埃里克森 著) (z-library.sk, 1lib.sk, z-lib.sk).pdf`
- 电子版（18.96 MB）：`/test-dataset/14_经济管理、人文社科与综合/游戏设定、艺术与科幻/大地巡旅电子版.pdf`
- 自扫版（156.79 MB）：`/test-dataset/14_经济管理、人文社科与综合/游戏设定、艺术与科幻/明日方舟资料集：大地巡旅（自扫版，画质普通，后续有更高画质会进行替换）.pdf`

目标：
1. **精准图文切分**：区分全页插画、多栏图文混排、图注/设定卡片与纯扫描页，支持同页多图独立切分并记录 `page_no`/`bbox`/区域类型，过滤背景装饰图，坚持按页流式处理防 `569.88 MB` OOM。
2. **图文绑定与索引增强**：在不修改冻结数据模型顶层字段的前提下，通过 `ChunkModel.metadata` 与证据/引用记录 `figure_id`/`bbox`/`caption`/`linked_chunk_ids` 与视觉卡片元数据，让图像区域卡片进入 FTS + 向量混合检索并可精准溯源回原页原图坐标。
3. 沉淀离线脱敏的合成多图 PDF 单元测试（RED → GREEN），并将实测结论写入 `docs/v4/notes/task-b-dadi-layout.md`。

## 2. 独占修改边界（严禁越界改其他槽位文件）
- 仅允许修改：`core/ingest/page_triage.py`、`core/ingest/local_visual_cards.py`、`core/layout/structured_content.py`、`core/retrieval/v4_retriever.py`、新增/修改对应单测 + `docs/v4/notes/task-b-dadi-layout.md` + 本文件 `HANDOFF-task-b.md`。
- 严禁修改：`census_summary.py`、`pdf_stream.py`、`scan.py`、`benchmark/observability/*`、`format_sandbox.py`、公共 `/workspace/HANDOFF.md`。

## 3. 硬约束
- 所有临时库/测试输出写到 `$TMPDIR`（`/tmp/wt-task-b`）；严禁把原书正文或受版权样本写入仓库。
- 严禁执行 `env`/`printenv`/打印 `os.environ`。
- 完成后在 `wt/task-b` 分支跑通 pytest 并 `git commit`，然后更新 `HANDOFF-task-b.md`。
""",
    },
    "task-c": {
        "title": "Task C: 合成续表「写点中断→全页恢复→激活」全流程进程峰值实测",
        "effort": "high",
        "owned": [
            "benchmark/observability/v4_ingest_memory.py",
            "benchmark/observability/v4_resume_memory.py",
            "benchmark/observability/v4_upsert_memory.py",
            "tests/core/ingest/test_v4_qdrant_batch_recovery.py",
            "docs/v4/notes/task-c-resume-peak.md",
        ],
        "body": """## 1. 本槽位目标与验收标准
- 承接上一阶段收尾项：复用 `benchmark/observability/v4_ingest_memory.py`（1,024 维哈希向量 + 模拟传输）和 `v4_resume_memory.py` 同一临时库顺序起新进程的方法：
  1. 用 33 页合成续表在 Qdrant 写点途中中断，核对全页复用、重试请求、清单、证据、双 FTS 索引与临时表清理一致；
  2. 实测 320 页、1,290 页从写点中断恢复到激活的完整进程峰值 RSS，识别峰值阶段；
  3. 记录完整实测表与优化建议到 `docs/v4/notes/task-c-resume-peak.md`（若发现需改 `archive_scanner.py` 或 `v4_artifact_store.py`，先在本笔记列出根因与设计，确认无冲突后再改或留待下一波单分支改动）。

## 2. 独占修改边界（严禁越界改其他槽位文件）
- 仅允许修改：`benchmark/observability/*`、`tests/core/ingest/test_v4_qdrant_batch_recovery.py`、新增专属基准测试 + `docs/v4/notes/task-c-resume-peak.md` + 本文件 `HANDOFF-task-c.md`。
- 严禁修改：`census_summary.py`、`page_triage.py`、`structured_content.py`、`v4_retriever.py`、`format_sandbox.py`、公共 `/workspace/HANDOFF.md`。

## 3. 硬约束
- 同一临时库顺序测量避免 `database is locked`，全部落到 `$TMPDIR`（`/tmp/wt-task-c`）。
- 严禁执行 `env`/`printenv`/打印 `os.environ`。
- 完成后在 `wt/task-c` 分支跑通 pytest 并 `git commit`，然后更新 `HANDOFF-task-c.md`。
""",
    },
    "task-d": {
        "title": "Task D: /test-dataset 其余困难格式（DjVu/EPUB/CHM/CAD/Office/负样本）离线提取与沙盒硬化",
        "effort": "high",
        "owned": [
            "core/ingest/format_sandbox.py",
            "tests/core/ingest/test_m2_t5_formats.py",
            "tests/core/ingest/test_m3_t1_cad_extractor.py",
            "tests/core/ingest/test_s4_t2_corpus_priority_and_guards.py",
            "docs/v4/notes/task-d-hard-formats.md",
        ],
        "body": """## 1. 本槽位目标与验收标准
- 从 `/test-dataset/MANIFEST.json` 选取非《大地巡旅》代表性困难样本：DjVu、EPUB、CHM、CAD（DXF/DWG）、DOCX/XLSX/PPTX、纯扫描 PDF、VBA 宏拒绝样本与 188 MB 超大图守卫样本。
- 在 `$TMPDIR` 隔离临时目录中跑真实格式提取、沙盒超时/边界检查、守卫拒绝和异常容错压测。
- 对真实样本暴露出的非 PDF 格式提取、沙盒工具检测或边界守卫缺陷，按 TDD 补齐脱敏单测与修复，实测汇总写入 `docs/v4/notes/task-d-hard-formats.md`。

## 2. 独占修改边界（严禁越界改其他槽位文件）
- 仅允许修改：`core/ingest/format_sandbox.py`、`tests/core/ingest/test_m2_t5_formats.py`、`tests/core/ingest/test_m3_t1_cad_extractor.py`、`tests/core/ingest/test_s4_t2_corpus_priority_and_guards.py` + `docs/v4/notes/task-d-hard-formats.md` + 本文件 `HANDOFF-task-d.md`。
- 严禁修改：`census_summary.py`、`pdf_stream.py`、`page_triage.py`、`local_visual_cards.py`、`structured_content.py`、`v4_retriever.py`、`benchmark/observability/*`、公共 `/workspace/HANDOFF.md`。

## 3. 硬约束
- `/test-dataset` 严格只读，临时文件一律落 `$TMPDIR`（`/tmp/wt-task-d`）；严禁复制原件进仓库。
- 严禁执行 `env`/`printenv`/打印 `os.environ`。
- 完成后在 `wt/task-d` 分支跑通 pytest 并 `git commit`，然后更新 `HANDOFF-task-d.md`。
""",
    },
}

WT_ROOT.mkdir(parents=True, exist_ok=True)
CODEX_WT_ROOT.mkdir(parents=True, exist_ok=True)
created = []

for slot, cfg in SLOTS.items():
    slot_dir = WT_ROOT / slot
    branch = f"wt/{slot}"
    tmp_dir = Path(f"/tmp/wt-{slot}")
    codex_dir = CODEX_WT_ROOT / slot
    tmp_dir.mkdir(parents=True, exist_ok=True)
    codex_dir.mkdir(parents=True, exist_ok=True)
    if AGENTS_TEMPLATE.is_file():
        shutil.copyfile(AGENTS_TEMPLATE, codex_dir / "AGENTS.md")
    if HANDOFF_SKILL_TEMPLATE.is_file():
        skill_dst = codex_dir / "skills" / "session-handoff"
        skill_dst.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(HANDOFF_SKILL_TEMPLATE, skill_dst / "SKILL.md")

    if not (slot_dir / ".git").exists():
        has_branch = subprocess.run(
            ["git", "-C", BASE_REPO, "show-ref", "--verify", "--quiet", f"refs/heads/{branch}"],
            check=False,
        ).returncode == 0
        if has_branch:
            subprocess.run(["git", "-C", BASE_REPO, "worktree", "add", str(slot_dir), branch], check=True)
        else:
            subprocess.run(["git", "-C", BASE_REPO, "worktree", "add", "-b", branch, str(slot_dir), BASE_BRANCH], check=True)

    handoff_file = slot_dir / f"HANDOFF-{slot}.md"
    if not handoff_file.exists():
        content = f"# {cfg['title']}\n\n" + cfg["body"]
        handoff_file.write_text(content, encoding="utf-8")
    created.append({"slot": slot, "dir": str(slot_dir), "branch": branch, "effort": cfg["effort"], "handoff": str(handoff_file)})

import json
print(json.dumps({"initialized": created}, ensure_ascii=False, indent=2))
'@

switch ($Action) {
    "init" {
        $out = Invoke-ContainerPython -PythonCode $initPy
        $out | ForEach-Object { Write-Host $_ }
    }
    "status" {
        $raw = (Invoke-ContainerPython -PythonCode $statusPy) -join "`n"
        if ($Json) {
            Write-Output $raw
            return
        }
        $data = $raw | ConvertFrom-Json
        Write-Host ("=== Pirten Parallel Supervisor | base={0}@{1} | slots={2} ===" -f $data.base_branch, $data.base_head, $data.slot_count) -ForegroundColor Cyan
        if ($data.slot_count -eq 0) {
            Write-Host "尚未初始化并行槽位，请先运行：.\supervise-slots.ps1 -Action init" -ForegroundColor Yellow
            return
        }
        foreach ($s in $data.slots) {
            $stateText = if ($s.tui_alive) { "RUNNING" } else { "IDLE" }
            $alertText = if (@($s.alerts).Count -gt 0) { (@($s.alerts) -join ",") } else { "OK" }
            $color = if ($alertText -ne "OK") { "Yellow" } elseif ($s.tui_alive) { "Green" } else { "Gray" }
            Write-Host ("[{0,-6}] {1,-7} branch={2,-10} +{3}c | turns={4} calls={5} | dirty={6} | handoff={7}B | {8}" -f `
                $s.slot, $stateText, $s.branch, $s.commits_ahead, $s.user_turns, $s.calls, $s.dirty_count, $s.handoff.bytes, $alertText) -ForegroundColor $color
        }
        $overlapProps = @($data.overlaps.PSObject.Properties)
        if ($overlapProps.Count -gt 0) {
            Write-Host "`n[WARNING] 检测到跨槽位文件重叠（可能产生合并冲突）：" -ForegroundColor Red
            foreach ($p in $overlapProps) {
                Write-Host ("  - {0}  <--  {1}" -f $p.Name, ((@($p.Value)) -join ", ")) -ForegroundColor Red
            }
        } else {
            Write-Host "`n跨槽位文件冲突检测：0 重叠（完全隔离）" -ForegroundColor Green
        }
    }
    "prompts" {
        Write-Host "=== 并行窗口启动命令与首轮提示词（各开 1 个 PowerShell 窗口） ===" -ForegroundColor Cyan
        $items = @(
            @{ Slot="task-a"; Effort="high";  Body="阅读 HANDOFF-task-a.md（以及 /workspace/HANDOFF.md），严格遵守独占文件边界开始执行任务 A（先做 /test-dataset 真实普查并汇报汇总，不要改其他槽位文件，交接写入 HANDOFF-task-a.md）。" },
            @{ Slot="task-b"; Effort="ultra"; Body="阅读 HANDOFF-task-b.md（以及 /workspace/HANDOFF.md），严格遵守独占文件边界开始执行任务 B（先抽样分析《大地巡旅》三版本的页面对象结构与图文切分现状，再提出并实施 TDD 增强方案，交接写入 HANDOFF-task-b.md）。" },
            @{ Slot="task-c"; Effort="high";  Body="阅读 HANDOFF-task-c.md（以及 /workspace/HANDOFF.md），严格遵守独占文件边界开始执行任务 C（先跑 33 页写点中断→全页恢复→激活验证，再测 320/1290 页进程峰值，交接写入 HANDOFF-task-c.md）。" },
            @{ Slot="task-d"; Effort="high";  Body="阅读 HANDOFF-task-d.md（以及 /workspace/HANDOFF.md），严格遵守独占文件边界开始执行任务 D（从 /test-dataset/MANIFEST.json 选取 DjVu/EPUB/CHM/CAD/Office 与负样本做提取和守卫压测，交接写入 HANDOFF-task-d.md）。" }
        )
        foreach ($it in $items) {
            $handoffName = "HANDOFF-$($it.Slot).md"
            $header = @"
工作节奏约定（防单会话撞顶）：
1. 每个会话尽量聚焦完成一个可独立验证的子任务，将助手轮次控制在 18~80 轮内；不允许开子代理。
2. 接近 60~75 轮或上下文较大时，不要继续硬撑或触发压缩，先跑完当前验证，再在工作区写好 $handoffName（当前进度、已改文件、验证结果、下一步清单），提醒我新开会话接着做。
3. 必须阅读 $handoffName（及 /workspace/HANDOFF.md）。
"@
            Write-Host ""
            Write-Host ("--- [{0}] (推荐思考档位: {1}) ---" -f $it.Slot, $it.Effort) -ForegroundColor Yellow
            Write-Host ("启动命令：E:\pirten-box-runtime\start-persistent-box.ps1 -Slot {0} -ReasoningEffort {1}" -f $it.Slot, $it.Effort)
            Write-Host "首轮提示："
            Write-Host ($header + "`n" + $it.Body)
        }
    }
    "cleanup" {
        if ([string]::IsNullOrWhiteSpace($Slot) -or $Slot -notmatch '^[a-zA-Z0-9_-]{1,32}$') {
            throw "cleanup 需要指定合法的 -Slot（例如 -Slot task-a）"
        }
        $slotSafe = $Slot.ToLowerInvariant()
        $cleanCmd = @"
set -euo pipefail
dir="/workspace-wt/$slotSafe"
if [ ! -e "$dir/.git" ]; then
  echo "Slot worktree not found: $dir"
  exit 0
fi
dirty=`$(git -C "$dir" status --porcelain | grep -v "HANDOFF-$slotSafe.md" || true)
if [ -n "`$dirty" ]; then
  echo "ERROR: $dir has uncommitted changes; commit or discard first:" >&2
  echo "`$dirty" >&2
  exit 2
fi
rm -f "$dir/HANDOFF-$slotSafe.md"
git -C /workspace/document-parser worktree remove "$dir"
echo "Removed worktree $dir (branch wt/$slotSafe preserved for audit/merge)."
"@
        $b64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes(($cleanCmd -replace "`r`n", "`n")))
        & docker exec -u 0:0 $ContainerName bash -lc "printf %s $b64 | base64 -d | bash -s"
        if ($LASTEXITCODE -ne 0) { throw "cleanup failed" }
    }
}
