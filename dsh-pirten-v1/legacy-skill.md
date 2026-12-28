---
name: parallel-codex-dispatch
description: Use when dispatching, scaling (2 to 32 concurrent slots), monitoring, auditing, or merging parallel non-interactive codex exec workers inside pirten-devbox or another isolated Docker devbox.
---

# Parallel Codex Exec Dispatch

## Overview

Dispatch 1 to 32 conflict-free, non-interactive `codex exec` worker sessions inside `pirten-devbox` using `E:\pirten-box-runtime\dispatch-exec.ps1` with 5-layer isolation, DPAPI memory-only API key injection, live RAM/PIDs telemetry, Pirten 100-call cap protection, hard pre-dispatch compliance gates, and safe patch-based merging back to `I:\DeepSeekWorkspce`.

- **Use this skill** for batch non-interactive `codex exec` waves (2, 4, 8, 16, or 32 slots) of **substantive engineering tasks (18–80 turns each)**.
- **Use `pirten-supervisor`** instead for supervising interactive TUI Codex windows (`task-a..d`).
- **Full Chinese User Manual (`说明书`)**: [MANUAL.md](./MANUAL.md)
- **Runnable 2-Slot Manifest Template**: [references/manifest-example.json](./references/manifest-example.json)
- **Proven 16-Slot Reference Template (`16/16` passed)**: [references/wave16-manifest-template.json](./references/wave16-manifest-template.json)
- **Required Shell**: **`pwsh` (PowerShell 7+)** — `dispatch-exec.ps1` enforces `#requires -Version 7.0`; **NEVER invoke via legacy `powershell.exe` 5.1**.

## Hard Pre-Dispatch Gates (Non-Negotiable — Enforced by `dispatch-exec.ps1`)

**NEVER dispatch a wave that violates either gate below.** `dispatch-exec.ps1` automatically aborts before launching any container process if any slot fails validation (run with `-ValidateOnly` first to dry-run check).

### Gate A: Short Tasks Are Strictly Forbidden (`短任务禁止派遣`)

Pirten requires **15–100 real programming turns with tool calls** per session; shallow sessions fail quality review and waste quota.

- **NEVER dispatch** any slot expected to take **`< 18` assistant turns** (or `> 80` turns, which risks hitting the 100-call hard cap).
- **Explicitly BANNED task types** (execute locally inline, or bundle multiple related micro-tasks into one cohesive `25–65`-turn module slot):
  - Single-file typos, comment/docstring tweaks, formatting, or 1–5 line config edits.
  - Read-only checks, status queries, grep inspections, or pure Q&A.
  - Any prompt whose task body (after stripping the mandatory prefix) is `< 160` non-whitespace characters, or lacks a **complete 4-stage engineering loop**:
    1. Read and analyze existing module contracts (read-only),
    2. Implement non-trivial feature / bugfix within exclusive file ownership,
    3. Write and run comprehensive offline `pytest` unit tests covering edge cases,
    4. Self-check (`git status`, zero leaked/non-placeholder credentials) and run scoped `git commit`.
- **Declare `"estimated_turns"` (`18..80`, recommended `25..65`)** on every slot in the manifest. `dispatch-exec.ps1` hard-blocks `< 18` or `> 80`.

### Gate B: Mandatory Fixed Prefix (`强制带固定前缀`)

Every single slot's `prompt` **MUST begin at character 0** with this exact prefix block (substituting `HANDOFF-<slot>.md` or `HANDOFF.md`):

```text
工作节奏约定（防单会话撞顶）：
1. 每个会话尽量聚焦完成一个可独立验证的子任务，将助手轮次控制在 18~80 轮内；不允许开子代理。
2. 接近 60~75 轮或上下文较大时，不要继续硬撑或触发压缩，先跑完当前验证，再在工作区写好 HANDOFF-<slot>.md（当前进度、已改文件、验证结果、下一步清单），提醒我新开会话接着做。
3. 必须阅读 HANDOFF-<slot>.md
```

Any slot missing the exact opening line `工作节奏约定（防单会话撞顶）：` or any mandatory clause (`18~80`, `不允许开子代理`, `60~75`, `HANDOFF`, `必须阅读`) is **immediately rejected** by `dispatch-exec.ps1`.

### Gate C: New Workspace Bootstrap & Multi-Agent Anti-Conflict (`新建工作区并发防冲突`)

When creating a brand-new workspace/repo or dispatching `2+` agents into a new workspace:

1. **Wave 0 Single-Threaded Bootstrap Commit FIRST**: Never fan out on an empty or dirty repo. Complete `git init -b <base>`, scaffold shared directory layout + contracts + `.gitignore` (explicitly ignoring `HANDOFF*.md`, `.env`, caches, temp DBs), and commit cleanly (`git status --porcelain` empty). `dispatch-exec.ps1` verifies a valid base commit and clean working tree before creating worktrees.
2. **Freeze Shared Hub & Root Manifest Files**: During multi-slot waves, workers MUST NOT edit root manifests/lockfiles (`pyproject.toml`, `package.json`, lockfiles, `Cargo.toml`, `go.mod`, `AGENTS.md`, `HANDOFF.md`) or shared barrel files (`__init__.py`, `index.ts`, `routes.py`). Workers create strictly additive files; the coordinator performs one hub-wiring commit after merging the wave.
3. **Per-Workspace Namespace Isolation**: Pass `-RepoPath /workspace/<ws_key> -WorkspaceKey <ws_key> -BaseBranch <base>` to `dispatch-exec.ps1` so worktrees (`/workspace-wt/<ws_key>/<slot>`), branches (`wt/<ws_key>/<slot>`), `CODEX_HOME` (`/root/.codex-wt/<ws_key>-<slot>`), and `TMPDIR` (`/tmp/wt-<ws_key>-<slot>`) never collide across projects.
4. **Explicit Disjoint `owned_files` & Ephemeral Runtime Resources**: Declare `"owned_files": [...]` per slot in the manifest. `dispatch-exec.ps1` statically blocks cross-slot file/directory overlap, duplicate test basenames (`test_*.py` / `*.test.ts`), `HANDOFF*.md` ownership, and multi-slot root hub edits. Tests must use `tmp_path`/`$TMPDIR` and dynamic ports (`port=0`) — never fixed ports or shared `/tmp/app.db`.
5. **Isolation-Zone Discipline & Host↔Container Sync**:
   - **Isolation boundary**: Never copy host keys/`.env`/unrelated corpora into `/workspace/<ws_key>`; inject `PIRTEN_API_KEY` only via `docker exec -e`. Workers stay strictly inside `/workspace-wt/<ws_key>/<slot>` and NEVER `git push` to host/remotes.
   - **Pre-Wave Sync**: Verify container `HEAD` matches host `HEAD` (or exact pinned remote commit SHA) and `git status --porcelain` is clean on BOTH sides before branching worktrees.
   - **Mid-Wave Freeze**: Do NOT commit to the base branch or edit overlapping host files while a wave is running.
   - **Post-Wave Atomic Sync-Back**: Merge sequentially in container → export `git diff --binary <pre_wave_sha>..HEAD` → `git apply --check` on host (preserving host-only files/mounts) → confirm clean trees & parity before Wave N+1.

## Step 1: Pre-Flight & Pilot-First Sizing

Never guess max concurrency or hand-roll ad-hoc `bash`/`xargs` loops. Before dispatching:

1. **Verify container, DPAPI key, RAM, and cgroup PIDs limit**:
   ```powershell
   docker ps --filter "name=pirten-devbox" --format "{{.Names}} {{.Status}}"
   Test-Path "E:\pirten-box-runtime\.secrets\pirten-pirten.dpapi"
   docker exec -u 0:0 pirten-devbox python3 -c "import pathlib; print('pids:', pathlib.Path('/sys/fs/cgroup/pids.current').read_text().strip(), '/', pathlib.Path('/sys/fs/cgroup/pids.max').read_text().strip()); print('\n'.join(l for l in pathlib.Path('/proc/meminfo').read_text().splitlines() if l.startswith(('MemTotal','MemAvailable'))))"
   ```
2. **Raise `pids-limit` if below `8192`**: Default Docker `pids-limit` (512) triggers `Resource temporarily unavailable (os error 11)` around 5 concurrent Codex workers. Fix live without restarting the container:
   ```powershell
   docker update --pids-limit 8192 pirten-devbox
   ```
3. **Sync container base branch** (`v4-archive-pilot` in `/workspace/document-parser`) to the exact commit expected before branching `wt/<slot>`.
4. **Run a 2-slot pilot before scaling to 16 or 32**: Measure `peak_mem_delta_mb` and `peak_pids_delta` from the pilot summary JSON first.
   - Verified 12 GiB WSL2 baseline (`OPENBLAS_NUM_THREADS=1`, `OMP_NUM_THREADS=1`): **~234 MiB/slot**, **~72 threads/slot**.
   - Verified 32-way full wave: peak `2,406 / 8,192` PIDs with `6,715.8 MiB` RAM remaining.

## Step 2: 5-Layer Isolation & CLI Contract

Always dispatch through `E:\pirten-box-runtime\dispatch-exec.ps1` (which installs `/opt/pirten-runtime/exec_slot_runner.sh`). **Target ONLY isolation-zone Codex (`pirten-devbox`), NEVER Windows host `<USER_HOME>\.codex`.** Every slot MUST preserve these invariants:

| Layer | Enforced Path / Setting | Critical Prohibition |
| :--- | :--- | :--- |
| 1. Git Worktree | `/workspace-wt/<slot>` (or `/workspace-wt/<ws_key>/<slot>`) | Never share one working tree across slots |
| 2. `CODEX_HOME` & Mandatory Rules | `/root/.codex-wt/<slot>` + auto-synced `AGENTS.md` + `skills/session-handoff/SKILL.md` | **NEVER place under `/tmp`**; **NEVER skip syncing `session-handoff` skill**; **NEVER touch Windows `<USER_HOME>\.codex`** |
| 3. Temp & Threads | `TMPDIR=/tmp/wt-<slot>`, `OPENBLAS_NUM_THREADS=1`, `OMP_NUM_THREADS=1` | Prevents SQLite lock collisions and thread storms |
| 4. Provider Config | `wire_api = "responses"`, `supports_websockets = false` | Never enable WebSockets on Pirten (HTTP 400 error) |
| 5. CLI Flags, Key & Zero-Empty-Session | DPAPI key via `docker exec -e PIRTEN_API_KEY`; `--dangerously-bypass-approvals-and-sandbox --no-subagents --trust`; assert non-empty `prompt_t1.txt` before launch | **NEVER pass `--ephemeral`**; **NEVER create empty/blank placeholder sessions** or retry-spawn sessions on preflight failure |

**Turn-2 Resume Rule**: When a manifest entry defines `turn2_prompt`, the runner checks `python3 /opt/pirten-runtime/check_calls.py` after Turn 1 and runs `codex exec resume --last` **ONLY if `API_CALLS < 72`**. **NEVER pass `--no-subagents` to `codex exec resume`** (it inherits from Turn 1 and rejects the flag).

## Step 3: Author Manifest & Mandatory Worker Guardrails

Write a UTF-8 JSON array manifest (see [references/manifest-example.json](./references/manifest-example.json)) with fields: `slot` (`^[a-zA-Z0-9_-]{1,32}$`, unique), `estimated_turns` (`18..80`), `owned_files` (disjoint relative paths checked statically by `dispatch-exec.ps1`), `prompt` (required, must pass Gate A & Gate B), and optional `effort` (`low|medium|high|ultra`), `turn2_prompt`, `handoff`.

Enforce these additional guardrails in every slot:

1. **Disjoint File Ownership & Unique Test Basenames**:
   - Assign strictly non-overlapping source files per slot.
   - Give every slot a uniquely named test file (e.g., `tests/test_<feature>_<slot>.py`) to avoid cross-branch pytest import collisions on duplicate basenames.
2. **Active 100-Call / 250K-Context Handoff Gate (`check_calls.py` + `session-handoff`, No `/compact`)**:
   - Pirten hard-caps each session at **100 calls** and **250K input context** with **no `/compact` auto-compaction**.
   - Every isolation-zone Codex slot automatically receives `codex-AGENTS.md` and `skills/session-handoff/SKILL.md` in `$CODEX_HOME` (verified fail-closed before launch).
   - Instruct workers to run `python3 /opt/pirten-runtime/check_calls.py` before each new subtask: soft wrap-up at `API_CALLS >= 65`, mandatory 5-section `HANDOFF.md` (+ `HANDOFF-${PIRTEN_SLOT}.md`) and **stop immediately** at `API_CALLS >= 68`, `78~80` turns, or `180K~200K` input tokens.
3. **Zero Empty Sessions (`严禁创建空会话`)**:
   - **NEVER** create blank/placeholder sessions in DeepSeekHarness or Codex. Always pass `-ValidateOnly` first; on any preflight failure, abort cleanly without creating worktrees or spawning retries.
   - `exec_slot_runner.sh` verifies non-empty `prompt_t1.txt` before invoking `codex exec`.
4. **Keep `HANDOFF*.md` Untracked**:
   - Instruct workers to `git add` only their scoped source and test files — never commit `HANDOFF-<slot>.md` or `HANDOFF.md`.
5. **Zero-Secret & Anti-False-Positive Credential Rule (CRITICAL)**:
   - Forbid `env`, `printenv`, `os.environ` dumps or echoing `PIRTEN_API_KEY` / `OPENAI_API_KEY`.
   - In code, configs, fixtures, and tests, **NEVER write custom non-placeholder literal strings** as values for auth headers or credential keys (`Authorization`, `Proxy-Authorization`, `X-API-Key`, `api_key`, `access_token`, `refresh_token`, `client_secret`, `signing_secret`, `password`) — even fake values like `"placeholder"` or synthetic `sk-...`/`AKIA...`/`ghp_...`/`BEGIN PRIVATE KEY` strings trigger Pirten's server-side credential scanner and fail the session.
   - Always use explicit placeholders (`placeholder`, `example-token`, `<your-token>`, `${API_KEY}`) or read from variables / `os.getenv(...)`.

## Step 4: Validate, Dispatch & Monitor (Require `pwsh` / PowerShell 7+)

Always invoke via **`pwsh -NoProfile -File ...`** (never legacy Windows PowerShell 5.1). Always dry-run validate (`-ValidateOnly`) first; on a validated container, pass `-MaxParallel <slot_count>` (up to `32`, sizing against live RAM):

```powershell
# 0. Pre-dispatch compliance gate (checks mandatory prefix, rejects short tasks, zero API calls)
pwsh -NoProfile -File E:\pirten-box-runtime\dispatch-exec.ps1 `
  -ManifestPath E:\pirten-box-runtime\logs\wave_16.json -ValidateOnly

# 1. Pilot first only on a brand-new environment (2 slots)
pwsh -NoProfile -File E:\pirten-box-runtime\dispatch-exec.ps1 `
  -ManifestPath E:\pirten-box-runtime\logs\pilot_manifest.json `
  -MaxParallel 2 -StaggerSeconds 2 -DefaultEffort high

# 2. Full concurrency (match slot count, up to 32; add -RepoPath/-WorkspaceKey/-BaseBranch for a new workspace)
# Reference structure: references/wave16-manifest-template.json (real 16/16 passing baseline)
pwsh -NoProfile -File E:\pirten-box-runtime\dispatch-exec.ps1 `
  -ManifestPath E:\pirten-box-runtime\logs\wave_16.json `
  -MaxParallel 16 -StaggerSeconds 2 -DefaultEffort high -TimeoutMinutes 35
```

Note: `-TimeoutMinutes` is enforced **independently per slot** (from each slot's own `StartedAt`), and on timeout the dispatcher terminates both the container-side `exec_slot_runner.sh`/`codex` process tree (`SIGTERM` → `SIGKILL`) and the host `docker` client.

Inspect live telemetry and results:
- Live slot dashboard: `pwsh -NoProfile -File E:\pirten-box-runtime\supervise-slots.ps1 -Action status -Json`
- Per-slot logs & summary JSON: `E:\pirten-box-runtime\logs\exec-<slot>-<stamp>.{out,err}.log` and `exec-summary-<stamp>.json`.

## Step 5: Audit, Merge & Cleanup Gate

Never merge blindly or `git push` directly between container and host. Follow this exact gate:

1. **Per-Branch Audit (inside `pirten-devbox`)**:
   - Confirm `exit_code == 0`, clean working tree (except untracked `HANDOFF-<slot>.md`), `0` cross-slot file overlaps, and `0` duplicate pytest basenames.
   - Inspect `git -C /workspace/document-parser diff v4-archive-pilot..wt/<slot>` against frozen interfaces (`core/providers/base.py`, `core/models/*`, `ProviderRegistry`, REST API v1, `parse()`) and security bans (`pickle`, `eval`, `verify=False`, hardcoded secrets, SSRF).
2. **Merge & Binary-Safe Patch Export to Host**:
   - Merge verified `wt/<slot>` branches sequentially into `v4-archive-pilot` inside `pirten-devbox`.
   - Export patch with `git diff --binary <base>..HEAD` and validate on host repo `I:\DeepSeekWorkspce\document-parser` with `git apply --check` before `git apply`.
   - Preserve host-only files and mounts (`I:\DeepSeekWorkspce\AGENTS.md`, `G:/技术书籍资料库` in `docker-compose.v4-prod.yml`, `remote-embedding.ps1`); never stage untracked `docs/v4/evidence/` or `real_corpus/`.
3. **Production-Image Cross-Domain Regression**:
   - Run full cross-domain pytest + Lite suite inside `deepseek-workspace-document-parser:v4-prod-20261225` with `--network none` and `:ro` mount to catch cross-branch interactions before committing.
4. **Cleanup Merged Worktrees**:
   ```powershell
   pwsh -NoProfile -File E:\pirten-box-runtime\supervise-slots.ps1 -Action cleanup -Slot <slot>
   ```
   (Or inside container: `git worktree remove --force /workspace-wt/<slot>`, `git worktree prune`, `git branch -D wt/<slot>`.)

## Common Mistakes & Red Flags

| Pitfall | Failure Mode | Fix |
| :--- | :--- | :--- |
| Dispatching `< 18`-turn micro-task | Pirten short-session rejection; blocked by `dispatch-exec.ps1` | Execute locally inline or merge into a 25–65 turn slot |
| Omitting `工作节奏约定（防单会话撞顶）：` prefix | Risk of subagent spawn / 100-call cap hit; blocked by `dispatch-exec.ps1` | Always prepend exact 3-clause prefix at char 0 |
| Fanning out on an empty/dirty new workspace or sharing hub files | `worktree add` failure or N-way merge conflict on `__init__.py` / `package.json` | Commit Wave 0 scaffold + `.gitignore` first; declare disjoint `owned_files`; wire hubs after merge |
| Reusing legacy `/workspace-wt/<slot>` across two projects | Cross-project worktree / `CODEX_HOME` corruption | Always pass `-RepoPath /workspace/<ws_key> -WorkspaceKey <ws_key>` for new workspaces |
| `CODEX_HOME=/tmp/...` | Codex v0.180.0 `Permission denied (os error 13)` | Always use `/root/.codex-wt/<slot>` |
| Passing `--ephemeral` | No `.jsonl` transcript; breaks `check_calls.py` & `resume` | Omit `--ephemeral`; rely on per-slot `CODEX_HOME` |
| `supports_websockets = true` | Pirten HTTP 400 unsupported WebSocket event | Keep `supports_websockets = false` |
| `pids.max = 512` | `os error 11` / `BrokenPipe` at 5+ slots | `docker update --pids-limit 8192 pirten-devbox` |
| `--no-subagents` on `resume` | CLI arg error on Turn 2 | Pass `--no-subagents` on Turn 1 only |
| `"placeholder"` in test | Pirten rejects session for credential leak | Use `example-token` / `placeholder` / `os.getenv(...)` |
| Invoking `powershell.exe` 5.1 instead of `pwsh` 7 | Quote-stripping on native args / rejected by `#requires -Version 7.0` | Always run **`pwsh -NoProfile -File ...`** (PowerShell 7+) |
| PS 5.1 `Start-Process` exit code | `ExitCode` returns `$null` | Use `pwsh` 7 + cache `$null = $proc.Handle` before exit + `WaitForExit()` |
| PS 5.1 `ConvertFrom-Json` 1-item array | Unwraps to scalar object | Cast explicitly to `[object[]]` |
| Chinese `.ps1` without UTF-8 BOM | Garbled strings / parse error in PS 5.1 | Save `.ps1` scripts with UTF-8 BOM |
