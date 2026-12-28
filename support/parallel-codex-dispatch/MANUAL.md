# 并行 Codex Exec 并发调用能力使用说明书

> **对应 Skill**：`parallel-codex-dispatch`（归属插件 `pirten-supervisor`）  
> **核心调度脚本**：`E:\pirten-box-runtime\dispatch-exec.ps1`  
> **配套监工脚本**：`E:\pirten-box-runtime\supervise-slots.ps1`  
> **轮次计数器**：容器内 `/opt/pirten-runtime/check_calls.py`（宿主机源 `E:\pirten-box-runtime\check_calls.py`）  
> **实测上限**：单机 Docker（12 GiB WSL2 内存）已实测稳定跑通 **1~32 路并发**（0 文件冲突）

---

## 一、定位与适用场景

`pirten-supervisor` 插件内包含两个互补 Skill，按使用方式选择：

| Skill | 适用模式 | 典型并发规模 | 驱动脚本 |
| :--- | :--- | :--- | :--- |
| **`parallel-codex-dispatch`**（本说明书） | 非交互批量代发 `codex exec`，无人值守执行、自动汇总日志与资源遥测 | **2 / 4 / 8 / 16 / 32 路** | `dispatch-exec.ps1` |
| **`pirten-supervisor`** | 交互式 TUI 多窗口巡检、轮次与重叠告警 | 1~4 路 | `supervise-slots.ps1` |

当你需要把一批**文件边界互不重叠**的开发、测试、审计或重构子任务批量并发派发给隔离容器内的官方 `codex exec` 时，使用本能力。

---

## 二、五层零冲突隔离架构

```mermaid
flowchart TD
    Host["宿主机 Windows PowerShell<br/>dispatch-exec.ps1 + DPAPI 加密密钥"] -->|docker exec -e PIRTEN_API_KEY| Box["隔离容器 pirten-devbox<br/>pids-limit=8192 / 独立命名空间"]
    Box --> S1["槽位 slot-1<br/>WT: /workspace-wt/slot-1 (wt/slot-1)<br/>CODEX_HOME: /root/.codex-wt/slot-1<br/>TMPDIR: /tmp/wt-slot-1"]
    Box --> S2["槽位 slot-2<br/>WT: /workspace-wt/slot-2 (wt/slot-2)<br/>CODEX_HOME: /root/.codex-wt/slot-2<br/>TMPDIR: /tmp/wt-slot-2"]
    Box --> SN["槽位 slot-N (最多 32 路)<br/>WT: /workspace-wt/slot-N (wt/slot-N)<br/>CODEX_HOME: /root/.codex-wt/slot-N<br/>TMPDIR: /tmp/wt-slot-N"]
    S1 --> Audit["跨分支审计 + git diff --binary 导出"]
    S2 --> Audit
    SN --> Audit
    Audit --> Prod["生产镜像回归测试<br/>--network none + :ro 挂载"]
    Prod --> Main["合并回主仓 I:\DeepSeekWorkspce"]
```

五个隔离层缺一不可：

1. **Git Worktree 隔离**：每个槽位独占 `/workspace-wt/<slot>` 目录与 `wt/<slot>` 分支，底层共用同一仓库对象库，零副本拷贝开销。
2. **文件所有权隔离**：通过任务清单和 `HANDOFF-<slot>.md` 声明独占文件边界与独立测试文件名（避免跨分支重名 pytest 文件）。
3. **`CODEX_HOME` 隔离**：固定指向 `/root/.codex-wt/<slot>`，防止并发写 `config.toml` 与 `state_5.sqlite` 锁冲突；**严禁放在 `/tmp` 下**（Codex v0.180.0 会因拒绝在 `/tmp` 下创建 helper binary 而报错 `Permission denied`）。
4. **`TMPDIR` 与数值线程隔离**：`TMPDIR=/tmp/wt-<slot>` 隔离 SQLite/pytest 临时目录；强制 `OPENBLAS_NUM_THREADS=1`、`OMP_NUM_THREADS=1`，杜绝并发线程风暴。
5. **密钥零落盘 + 防误判隔离**：宿主机通过 Windows DPAPI（`E:\pirten-box-runtime\.secrets\pirten-pirten.dpapi`）在内存解密，仅通过 `docker exec -e PIRTEN_API_KEY` 注入进程环境，不写入容器磁盘、不进入镜像、不出现在命令行参数中；同时通过 `codex-AGENTS.md` 严禁打印环境变量及写入逼真假密钥。

---

## 三、前置条件与首次初始化

### 1. 检查运行中容器与 `pids-limit`

```powershell
# 确认 pirten-devbox 正在运行
docker ps --filter "name=pirten-devbox" --format "{{.Names}} {{.Status}}"

# 检查容器可用内存与 cgroup PIDs 上限
docker exec -u 0:0 pirten-devbox python3 -c "import pathlib; print('pids:', pathlib.Path('/sys/fs/cgroup/pids.current').read_text().strip(), '/', pathlib.Path('/sys/fs/cgroup/pids.max').read_text().strip()); print('\n'.join(l for l in pathlib.Path('/proc/meminfo').read_text().splitlines() if l.startswith(('MemTotal','MemAvailable'))))"
```

> [!IMPORTANT]
> Docker 默认 `--pids-limit 512` 在 5 个以上 Codex 实例并发时会触发 `Resource temporarily unavailable (os error 11)`。若 `pids.max` 小于 `8192`，请立即热更新（无需重启容器）：
> ```powershell
> docker update --pids-limit 8192 pirten-devbox
> ```

### 2. 确认 DPAPI 密钥持久化就绪

```powershell
Test-Path "E:\pirten-box-runtime\.secrets\pirten-pirten.dpapi"
```

- 返回 `True`：调度器自动以当前 Windows 用户身份解密进内存，无需每次手输 API Key。
- 返回 `False`：先运行一次 `E:\pirten-box-runtime\start-persistent-box.ps1` 完成加密保存，或仅在当前会话临时注入 `$env:PIRTEN_API_KEY`。

### 3. 确认容器基准分支已同步

开波次前确认容器内 `/workspace/document-parser` 的基准分支（默认 `v4-archive-pilot`）处于预期提交且工作区干净：

```powershell
docker exec -u 0:0 pirten-devbox git -C /workspace/document-parser status --short --branch
```

---

## 四、快速上手：四步跑通并发流水线

### 第 1 步：编写任务清单 JSON（严守非短任务、独占边界与强制前缀门禁）

参考 2 路模板 [references/manifest-example.json](./references/manifest-example.json) 或实测 **16/16 全绿** 的 16 路并发模板 [references/wave16-manifest-template.json](./references/wave16-manifest-template.json)，在 `E:\pirten-box-runtime\logs\` 下新建 UTF-8 JSON 数组文件：

- 每个任务对象包含 `slot`、`estimated_turns`（`18..80`，建议 `25..65`）、`prompt`，可选 `effort`、`handoff`、`turn2_prompt`。
- **硬门槛 1（强制前缀）**：每条 `prompt` **必须以 `工作节奏约定（防单会话撞顶）：` 顶格开头**，并包含 `18~80`、`不允许开子代理`、`60~75`、`HANDOFF`、`必须阅读` 全部关键条款。
- **硬门槛 2（短任务禁止派遣）**：严禁派发预计 `< 18` 轮的微任务（改 typo、加注释、只读查询、单行配置修改等）；去除固定前缀后的任务正文必须 `>= 160` 有效字符，且明确包含 **阅读契约 → 实质实现 → 离线 `pytest` 测试 → 独占范围 `git commit`** 完整闭环。零散微任务请本地直接处理，或合并成一个 `25~65` 轮的完整模块槽位。
- 严格切分每个槽位的**独占修改文件**与**独占测试文件名**。

### 第 2 步：零调用预检（`-ValidateOnly`，**强制使用 `pwsh` PowerShell 7+**）

> [!IMPORTANT]
> `dispatch-exec.ps1` 已强制声明 `#requires -Version 7.0`，**必须使用 `pwsh`（PowerShell 7）调用**，禁止使用旧版 `powershell.exe` 5.1（可避免原生参数双引号剥离等兼容性坑）。

先用 `-ValidateOnly` 校验清单，零 Docker 启动、零 API 消耗即可拦截缺前缀、短任务、文件重叠或疑似明文凭据：

```powershell
pwsh -NoProfile -File E:\pirten-box-runtime\dispatch-exec.ps1 `
  -ManifestPath E:\pirten-box-runtime\logs\pilot_manifest.json `
  -ValidateOnly
```

### 第 3 步：新环境先 2 路试跑（Pilot）验证链路与资源占用

```powershell
pwsh -NoProfile -File E:\pirten-box-runtime\dispatch-exec.ps1 `
  -ManifestPath E:\pirten-box-runtime\logs\pilot_manifest.json `
  -MaxParallel 2 `
  -StaggerSeconds 2 `
  -DefaultEffort high
```

查看控制台输出的汇总 JSON（同时写入 `E:\pirten-box-runtime\logs\exec-summary-<stamp>.json`），确认 `failed == 0` 且 `min_mem_avail_mb`、`peak_pids` 充裕。

### 第 4 步：满并发扩容（16 路 / 32 路，每槽位独立超时计时）

```powershell
# 16 路满并发（参考模板 references/wave16-manifest-template.json）
pwsh -NoProfile -File E:\pirten-box-runtime\dispatch-exec.ps1 `
  -ManifestPath E:\pirten-box-runtime\logs\wave_16.json `
  -MaxParallel 16 `
  -StaggerSeconds 2 `
  -DefaultEffort high `
  -TimeoutMinutes 35

# 32 路全并发（建议错峰 2~3 秒平滑启动）
pwsh -NoProfile -File E:\pirten-box-runtime\dispatch-exec.ps1 `
  -ManifestPath E:\pirten-box-runtime\logs\wave_32.json `
  -MaxParallel 32 `
  -StaggerSeconds 2 `
  -DefaultEffort high `
  -TimeoutMinutes 40
```

---

## 五、调度器参数与任务清单规范

### `dispatch-exec.ps1` 全参数表

| 参数 | 必填 | 默认值 | 说明 |
| :--- | :---: | :--- | :--- |
| `-ManifestPath` | 是 | 无 | UTF-8 JSON 任务清单路径 |
| `-MaxParallel` | 否 | `4` | 最大并发槽位数，范围 `1..32` |
| `-StaggerSeconds` | 否 | `2` | 槽位错峰拉起间隔（秒），范围 `0..30`，降低瞬时 429 与 CPU 尖峰 |
| `-ContainerName` | 否 | `"pirten-devbox"` | 目标隔离容器名 |
| `-RepoPath` | 否 | `"/workspace/document-parser"` | 容器内目标仓库路径；新建工作区请显式指定（如 `/workspace/my-app`） |
| `-WorkspaceKey` | 否 | `""`（自动推导） | 多工作区隔离命名空间（非默认仓库自动按目录名推导），隔离 worktree/分支/`CODEX_HOME`/`TMPDIR` |
| `-BaseBranch` | 否 | `"v4-archive-pilot"` | 新建 `wt/.../<slot>` 分支的基准分支（新建仓库常为 `main`） |
| `-PirtenModel` | 否 | `"gpt-6.3-astra"` | Pirten 模型名 |
| `-PirtenBaseUrl` | 否 | `"https://free.pirten.com/v1"` | Pirten Responses API 基础地址 |
| `-DefaultEffort` | 否 | `"high"` | 默认推理档位：`low` / `medium` / `high` / `ultra` |
| `-TimeoutMinutes` | 否 | `35` | **单槽位独立**超时时间（分钟，按各槽位自身启动时刻计算）；超时后自动 `SIGTERM`/`SIGKILL` 清理容器内对应进程树并终止宿主客户端，记 `exit_code=124` |
| `-ValidateOnly` | 否 | `$false` | 仅执行合规预检（强制前缀、非短任务闭环、`estimated_turns` 18..80、明文凭据静态扫描），不启动容器、不消耗 API |

### 清单 JSON 字段规范

| 字段 | 必填 | 校验/说明 |
| :--- | :---: | :--- |
| `slot` | 是 | 匹配 `^[a-zA-Z0-9_-]{1,32}$`，清单内唯一；运行时转小写，用于分支、工作树目录与日志名 |
| `estimated_turns` | 强烈建议 | 预计助手轮次，硬门禁范围 **`18..80`**（推荐 `25..65`）；`< 18` 直接按短任务拒派，`> 80` 按撞顶风险拒派 |
| `owned_files` | 强烈建议（新工作区必填） | 本槽位独占修改/新增的相对路径数组；`dispatch-exec.ps1` 静态拦截跨槽位路径重叠、目录包含重叠、同名测试文件冲突、以及多槽位修改根级枢纽/锁文件 |
| `prompt` | 是 | Turn 1 提示词，自动写入 `/tmp/wt-<slot>/prompt_t1.txt`；**强制以 `工作节奏约定（防单会话撞顶）：` 开头**且正文 `>= 160` 有效字符并含测试+提交闭环 |
| `effort` | 否 | 覆盖 `-DefaultEffort`，可选 `low` / `medium` / `high` / `ultra` |
| `handoff` | 否 | 预置写入 `/workspace-wt/<slot>/HANDOFF-<slot>.md` 的任务边界说明；**严禁提交到 git** |
| `turn2_prompt` | 否 | 可选二轮收口/复核提示词。Turn 1 结束后，运行器自动调用 `check_calls.py`，仅在 **`API_CALLS < 72`** 时通过 `codex exec resume --last`（不重复传 `--no-subagents`）触发 Turn 2；若 `>= 72` 则安全跳过防止撞 100 次上限 |

### 容器内运行器固定约定

`dispatch-exec.ps1` 自动将 `/opt/pirten-runtime/exec_slot_runner.sh` 下发到容器内，每个槽位固定执行（**仅作用于隔离区容器 `pirten-devbox` 内的 Codex，严禁改动 Windows 宿主机 `<USER_HOME>\.codex`**）：

- 强制校验并同步 `/opt/pirten-runtime/codex-AGENTS.md` → `$CODEX_HOME/AGENTS.md` 与 `/opt/pirten-runtime/skills/session-handoff/SKILL.md` → `$CODEX_HOME/skills/session-handoff/SKILL.md`（任一缺失即 `exit 3` 熔断拒启）
- 导出 `PIRTEN_SLOT="$SLOT"` 供交接单与 `check_calls.py` 精确识别当前槽位
- **零空会话硬门禁**：启动 `codex exec` 前校验 `$TMPDIR/prompt_t1.txt` 非空且含非空白字符（否则 `exit 4` 拒启）；禁止任何工具预先批量创建空/占位会话，预检失败立即中止而非循环重试
- 写入 `$CODEX_HOME/config.toml`：`wire_api = "responses"`、**`supports_websockets = false`**、`approval_policy = "never"`、`sandbox_mode = "danger-full-access"`
- 启动命令：`codex exec --dangerously-bypass-approvals-and-sandbox --no-subagents --trust --effort "$EFFORT" --reasoning-summary detailed`（**不使用 `--ephemeral`**，确保 `.jsonl` 会话日志落盘供轮次计数与续跑使用）

---

## 六、实时监工、日志产物与硬件容量参考

### 实时监工命令

在另一 PowerShell 窗口可随时只读巡检各槽位进度、API 调用次数与跨槽位文件重叠：

```powershell
# 人类可读面板
powershell -NoProfile -File E:\pirten-box-runtime\supervise-slots.ps1 -Action status

# 结构化 JSON（便于脚本/Agent 解析）
powershell -NoProfile -File E:\pirten-box-runtime\supervise-slots.ps1 -Action status -Json
```

### 日志与汇总产物（`E:\pirten-box-runtime\logs\`）

- `exec-<slot>-<runStamp>.out.log`：槽位标准输出（含 Turn 1/2 进度、`check_calls.py` 遥测、最终 `git status` 与 `git log -n 2`）
- `exec-<slot>-<runStamp>.err.log`：槽位标准错误流
- `exec-summary-<runStamp>.json`：批次汇总报告（`total_slots`、`succeeded`、`failed`、`pre_mem_avail_mb`、`min_mem_avail_mb`、`peak_mem_delta_mb`、`pre_pids`、`peak_pids`、`peak_pids_delta` 以及各槽位耗时和退出码）

### 实测资源容量参考（宿主机 WSL2 12 GiB RAM / `pids-limit=8192`）

| 并发规模 | 预估峰值内存增量 | 实测可用内存低点 | 峰值 PIDs / 上限 | 备注 |
| :---: | :---: | :---: | :---: | :--- |
| 2 路试跑 | ~470 MiB | > 10,500 MiB | ~210 / 8,192 | 建议每次大波次前必跑 |
| 16 路并发 | ~3.7 GiB | ~7,800 MiB | ~1,250 / 8,192 | 稳定无压力 |
| 32 路全并发 | ~5.0~5.2 GiB | **6,715.8 MiB** | **2,406 / 8,192** | 实测 31/32 零冲突通过（1 路因测试凭据误判复盘） |

> 经验单槽基线：`~234 MiB/slot`，`~72 threads/slot`（依赖 `OPENBLAS_NUM_THREADS=1`、`OMP_NUM_THREADS=1`）。

---

## 七、风控与高质量通过率红线

以下 5 条红线直接决定 Pirten 通过率与并发额度，前两条已下沉为 `dispatch-exec.ps1` **启动前硬拦截**（违规直接报错中止，绝不浪费一次 API 调用）：

1. **短任务严格禁止派遣（防不足 15 轮判不合格）**：
   - Pirten 要求单会话连续完成 `15~100` 轮真实编程对话（含工具调用）。任何预计 `< 18` 轮的微任务（改 typo、加注释、查状态、只读问答、单行配置修改）一律禁止走并发派发，请在本地直接完成或合并为 `25~65` 轮的完整模块任务。
   - `dispatch-exec.ps1` 硬拦截：`estimated_turns < 18` 或 `> 80`、去前缀后正文 `< 160` 有效字符、或缺少 `pytest`/测试与独占 `git commit` 闭环要求。
2. **强制携带固定前缀（防开子代理与 100 轮撞顶）**：
   - 每条 `prompt` 必须从第 0 字符起严格携带 `工作节奏约定（防单会话撞顶）：` 及其全部核心条款（`18~80`、`不允许开子代理`、`60~75`、`HANDOFF`、`必须阅读`）；缺失或被篡改将被调度器直接拒派。
   - 要求 Worker 在开启新子步骤前调用 `python3 /opt/pirten-runtime/check_calls.py`：达到 `API_CALLS >= 65`（`WRAP_UP_SOON`）即刻停止扩张并收尾提交，绝对不冲 80+ 轮。
3. **严防明文密钥泄露与鉴权字段正则误判**：
   - 严禁在提示词、命令或测试中执行 `env`、`printenv`、`os.environ` 转储，严禁回显 `PIRTEN_API_KEY` / `OPENAI_API_KEY`。
   - **极易踩坑（实测复盘教训）**：在代码或测试字典/JSON 中出现 `Authorization`、`Proxy-Authorization`、`X-API-Key`、`access_token`、`refresh_token`、`client_secret` 等常见鉴权字段名时，**即使写入自定义虚拟测试串（如 `"placeholder"`）或假 `sk-...`/`AKIA...`/`ghp_...`/`BEGIN PRIVATE KEY`**，也会触发服务端凭据扫描误判导致整条会话判不合格！
   - **正确写法**：统一使用明确占位符（`placeholder`、`example-token`、`<your-token>`、`${API_KEY}`），或从变量 / `os.getenv(...)` 读取。
4. **文件独占与测试命名唯一**：
   - 禁止两个并发槽位修改同一个源码文件或共享文档（如 `HANDOFF.md`）。
   - 每个槽位新增测试使用带槽位或独立功能前缀的文件名，防止合并后出现同名 pytest 模块导入冲突。
   - `HANDOFF-<slot>.md` 保持 untracked，禁止被 `git add`。
5. **强制使用 `pwsh`（PowerShell 7+）**：
   - `dispatch-exec.ps1` 已通过 `#requires -Version 7.0` 硬锁定 PowerShell 7；统一使用 `pwsh -NoProfile -File <script>` 调用，禁止再使用旧版 `powershell.exe` 5.1。
   - 自建中文 `.ps1` 脚本建议保存为 UTF-8 with BOM 兼容；`Start-Process` 获取退出码前读取 `$null = $proc.Handle` 并 `WaitForExit()`；`ConvertFrom-Json` 结果强转 `[object[]]` 防止单元素被拆箱。

---

## 八、新建工作区与新工作区多代理并发防冲突规范

当你要在容器或宿主机上**从零新建工作区/新仓库**并启用多代理并发开发时，必须按以下 5 条铁律执行，避免空仓库派生失败、共享入口文件 N 路合并冲突或跨项目串扰：

### 1. Wave 0 单线程奠基提交（先提交基线，再并发派发）

严禁在空目录、未 `git init` 或存在未提交改动的脏工作树上拉起并发代理。先由协调者单线程完成 Wave 0 基线提交：

```bash
mkdir -p /workspace/my-new-app
cd /workspace/my-new-app
git init -b main
# 创建目录骨架、共享契约/接口、依赖清单、AGENTS.md，并在 .gitignore 忽略 HANDOFF*.md 与临时缓存
printf 'HANDOFF*.md\n.env\n.pytest_cache/\n__pycache__/\n*.db-wal\n*.db-shm\n.tmp/\nlogs/\n' > .gitignore
git add .
git commit -m "chore: Wave 0 workspace scaffold and shared contracts"
git status --porcelain   # 必须为空
```

> `dispatch-exec.ps1` 启动前会自动校验目标仓库已初始化 Git、基线分支存在有效提交且主工作树干净，不满足直接中止。

### 2. 并发波次冻结共享枢纽文件（只做增量文件，合并后统一接线）

在 2+ 代理并发期间，**禁止** Worker 槽位修改共享入口与根级清单文件：
- 根级清单/锁文件：`pyproject.toml`、`package.json`、`package-lock.json`、`pnpm-lock.yaml`、`Cargo.toml`、`go.mod`、`AGENTS.md`、`HANDOFF.md`
- 共享聚合入口：`__init__.py`、`index.ts`、`main.py`、`routes.py`、`README.md`

**正确做法**：每个并发槽位只新增/修改各自独占的独立模块与带槽位前缀的测试文件；等全波次分支审计并合并回基线后，由协调者执行**一次单线程接线提交**统一更新导出、路由和文档。

### 3. 多工作区命名空间强隔离（互不踩踏）

同一 `pirten-devbox` 内同时开发多个项目时，通过 `-RepoPath` 与 `-WorkspaceKey` 自动隔离 4 处路径：

| 隔离项 | 默认旧仓 (`document-parser`) | 新工作区 (`-RepoPath /workspace/<ws_key>`) |
| :--- | :--- | :--- |
| Worktree 目录 | `/workspace-wt/<slot>` | `/workspace-wt/<ws_key>/<slot>` |
| Git 分支 | `wt/<slot>` | `wt/<ws_key>/<slot>` |
| `CODEX_HOME` | `/root/.codex-wt/<slot>` | `/root/.codex-wt/<ws_key>-<slot>`（仍严禁 `/tmp`） |
| `TMPDIR` | `/tmp/wt-<slot>` | `/tmp/wt-<ws_key>-<slot>` |

新工作区派发示例：

```powershell
powershell -NoProfile -File E:\pirten-box-runtime\dispatch-exec.ps1 `
  -ManifestPath E:\pirten-box-runtime\logs\myapp_wave1.json `
  -RepoPath /workspace/my-new-app `
  -WorkspaceKey my-new-app `
  -BaseBranch main `
  -MaxParallel 4 -StaggerSeconds 2
```

### 4. 清单声明 `owned_files` + 运行时零共享状态

- 每个槽位在清单 JSON 中声明 `owned_files` 相对路径列表；`dispatch-exec.ps1`（含 `-ValidateOnly`）启动前静态拦截：
  - 跨槽位文件重叠或父子目录包含重叠
  - 跨槽位同名测试文件（如两槽位各自新建 `test_core.py`）
  - 误将 `HANDOFF*.md` 列入 `owned_files`
  - 多槽位并发波次触碰根级共享清单/锁文件
- 槽位内测试与本地服务禁止硬编码固定端口（`8000`、`5432`、`6379`）或固定临时路径（`/tmp/app.db`），统一使用 `tmp_path` / `$TMPDIR` 与动态端口（`port=0`）。

### 5. 分波次推进（Wave 0 → 并行 Wave 1..N → 审计合并接线 → 清理）

有上下游依赖的任务切分成串行波次，每波次内部保持 100% 文件无交集；每波次合并并跑通全量离线回归后再开启下一波次。

### 6. 隔离区使用纪律与宿主↔容器同步规范

- **隔离区边界红线**：
  - 严禁把宿主机 `.env`、DPAPI 密钥文件、API Key 或无关私人资料库拷贝进 `/workspace/<ws_key>`；`PIRTEN_API_KEY` 仅允许由宿主机内存经 `docker exec -e` 注入。
  - Worker 仅限在各自 `/workspace-wt/<ws_key>/<slot>` 与 `$TMPDIR` 内活动，严禁在容器内执行 `git push` 推送远端或越界修改宿主机路径。
- **三段式同步铁律（防基线漂移与补丁冲突）**：
  1. **开波前强同步**：派发前核对容器基线提交（`git -C /workspace/<ws_key> rev-parse HEAD`）与宿主机主仓 `HEAD`（或目标远端固定 SHA）完全一致，且双方 `git status --porcelain` 均为空。严禁从陈旧快照派生 worktree。
  2. **波次期间基线冻结**：并发槽位运行期间，禁止向容器基线分支提交改动，也禁止在宿主机同时编辑同波次涉及的文件。
  3. **波次后原子回流**：容器内顺序 `--no-ff` 合并并跑完审计 → `git diff --binary <pre_wave_sha>..HEAD` 导出补丁 → 宿主机先 `git apply --check` 再应用（保护宿主机专有文件/挂载）→ 确认双方工作树干净且提交基线重新对齐后再开下一波次。

---

## 九、审计、合并回主仓、全量回归与清理标准流程

批处理结束后，**禁止直接 `git push` 覆盖宿主机仓库**，必须按以下 5 步收口：

1. **汇总检查与冲突审计**（容器内）：
   - 核对 `exec-summary-<stamp>.json` 中各槽位 `exit_code == 0`。
   - 逐分支核查 `git -C /workspace/document-parser diff --name-only v4-archive-pilot..wt/<slot>`，确认 **0 跨槽文件重叠**、无 `HANDOFF-*.md` 入库、无重名测试文件。
   - 审查 diff 未破坏冻结接口（`core/providers/base.py`、`core/models/*`、`ProviderRegistry`、REST API v1、`parse()`），无 `pickle`/`eval`/`verify=False`/硬编码凭据/SSRF 风险。
2. **容器内顺序合并**：
   ```bash
   git -C /workspace/document-parser checkout v4-archive-pilot
   git -C /workspace/document-parser merge --no-ff wt/<slot> -m "merge: integrate wt/<slot>"
   ```
3. **二进制安全补丁回流宿主机主仓**：
   ```powershell
   # 从容器导出自基线提交以来的二进制安全补丁
   docker exec -u 0:0 pirten-devbox git -C /workspace/document-parser diff --binary <base_commit>..HEAD > E:\pirten-box-runtime\logs\wave_merge.patch

   # 在宿主机主仓先做预检，再应用
   git -C I:\DeepSeekWorkspce\document-parser apply --check E:\pirten-box-runtime\logs\wave_merge.patch
   git -C I:\DeepSeekWorkspce\document-parser apply E:\pirten-box-runtime\logs\wave_merge.patch
   ```
   > [!CAUTION]
   > 确认补丁未改动宿主机受保护内容：`I:\DeepSeekWorkspce\AGENTS.md`、`docker-compose.v4-prod.yml` 中的 `G:/技术书籍资料库` 挂载、`remote-embedding.ps1`；同时不要暂存未跟踪的 `docs/v4/evidence/` 或 `real_corpus/`。
4. **生产镜像跨域全量回归**：
   在离线只读生产镜像中跑跨模块全量测试 + Lite 套件，验证多分支合并后无集成退化：
   ```powershell
   docker run --rm --network none -v I:\DeepSeekWorkspce\document-parser:/app:ro -w /app deepseek-workspace-document-parser:v4-prod-20261225 pytest -q
   ```
5. **提交主仓并清理已合并槽位**：
   ```powershell
   # 主仓验证通过后提交，然后逐槽位清理 worktree 与分支
   powershell -NoProfile -File E:\pirten-box-runtime\supervise-slots.ps1 -Action cleanup -Slot <slot>
   ```

---

## 十、常见故障排障速查表

| 症状 / 报错 | 根因 | 解决方法 |
| :--- | :--- | :--- |
| `Resource temporarily unavailable (os error 11)` / `BrokenPipe` | 容器 cgroup `pids.max` 默认仅 512，5+ 路并发耗尽线程配额 | 执行 `docker update --pids-limit 8192 pirten-devbox` |
| `Cannot create Codex helper binaries because CODEX_HOME resolves under /tmp` / `Permission denied (os error 13)` | `CODEX_HOME` 被设在 `/tmp` 下 | 改用 `/root/.codex-wt/<slot>`（`dispatch-exec.ps1` 已默认遵守） |
| `HTTP 400: 不支持的 WebSocket 事件类型` | `config.toml` 开启了 `supports_websockets = true` | 改为 `supports_websockets = false` |
| `check_calls.py` 无记录或 `resume --last` 找不到会话 | 调用 `codex exec` 时误传了 `--ephemeral` | 移除 `--ephemeral`，保持每槽独立 `CODEX_HOME` |
| Turn 2 报未知参数 `--no-subagents` | `codex exec resume --last` 禁止重复传 `--no-subagents` | 仅在 Turn 1 传 `--no-subagents`（`dispatch-exec.ps1` 已修复） |
| Pirten 判未通过：`命中明文密钥或凭据` | 测试中在 `Authorization`/`X-API-Key` 等字段写了自定义非占位串（如 `"placeholder"`） | 改为 `placeholder`/`example-token`/`<your-token>`/`${API_KEY}` 或变量读取 |
| 突发大面积 `429 Too Many Requests` | 瞬时同时拉起过多请求或服务端高峰限流 | 增大 `-StaggerSeconds`（如 3~5 秒）或先降 `-MaxParallel`；429 限流不扣通过率 |
| PS 5.1 汇总 JSON 中 `exit_code` 为空或单任务清单报错 | 未缓存 `$proc.Handle` 或 `ConvertFrom-Json` 拆箱单元素数组 | 使用新版 `dispatch-exec.ps1`（已内置双修复） |
