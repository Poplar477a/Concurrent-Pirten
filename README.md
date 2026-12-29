# Concurrent-Pirten

[1.0.0-rc1 预发布与下载](https://github.com/Poplar477a/Concurrent-Pirten/releases/tag/1.0.0-rc1) · [Codex 安装指南](codex/README.md) · [问题反馈与功能建议](https://github.com/Poplar477a/Concurrent-Pirten/issues/new/choose)

本项目提供 DSH 原生插件 2.9.7 和独立 Codex 插件 1.3.1。下文介绍 DSH 端的功能、运行边界与开发流程。两个组件的安装方式见[预发布说明](docs/releases/1.0.0-rc1.md)。

本项目的原创代码和文档采用 [MIT 许可证](LICENSE)，包括 DSH 和独立 Codex 插件。随附的 Zod 依赖保留[原作者的许可和版权声明](vendor/LICENSE.zod)。

## 1.0.0-rc1 改进

[四个版本与安装入口](docs/editions.md) · [2026 年 12 月 29 日改进记录](docs/2026-12-29-web-and-concurrency.md) · [Codex 终端操作](docs/editions/terminal.md) · [会话与双端统一记录](docs/2026-12-29-session-and-parity.md) · [八项问题复核](docs/2026-12-29-eight-issues.md) · [实际 32 路审查](docs/2026-12-29-review32.md)

Windows、Linux 的 Codex CLI-Web 版均集成终端面板，Linux CLI-CLI 版去除了 Web 组件。DSH 和独立 Codex 各保存最近 128 个不同的工作槽会话 ID。新 Codex Docker 任务从停机封存起保留 6 小时，释放容器时保留索引与批次证据。运行 `sh codex/pirten panel sessions` 可在本机查看 Codex 索引。没有原容器时不能只凭 ID 恢复。

## 2.9.7 封存对话保留期

main 分支已补充[隔离工作槽敏感工具结果提前拦截与受阻诊断](docs/2026-12-29-blocked-slots.md)。新建工作槽在工具结果发送到上游前进行本地格式筛查，主指挥会话不受此钩子影响。该修复尚未包含在已发布的 1.0.0-rc1 附件中。

[工作槽会话保留与紧急补发](docs/session-retention.md)说明了双端最近 128 条 ID 索引和独立 Codex 的 6 小时封存。以下是 DSH 的工作区归档规则。

原生插件的独立 Codex 工作槽从封存起保留 6 小时。原地修复结束后重新计时。旧记录使用封存终态文件的修改时间。主面板服务启动时及每分钟检查一次，停机后下次启动补查。已到期且归属核验通过的独立槽位按完整容器 ID 释放。排队中、运行中、待确认归属或正在修复的槽位不参与。手动回收仍可提前释放。

删除范围为工作槽容器内的 Codex 对话及临时运行文件。保留 Git 归档、派发指令、交接和审计记录。未归档或有紧急修复的工作区先在隔离仓 /recovery/<批次>/<槽位>/ 保存 work.tar.gz 与 git.tar.gz，原始工作树和 Git 元数据分别留存，不包含 CODEX_HOME 或临时运行目录。工作副本校验失败则不删除，下一次扫描重试。已清理的草稿可从工作副本读取，无法继续原对话。此策略不作用于宿主聊天、云端记录、旧共享容器或独立 CLI 的临时执行环境。

## 主会话与执行边界

主会话按任务需要选用宿主工具或隔离工具。普通会话与专用预设使用同一份简短用法，详细示例见 [技能说明](plugin/SKILL.md)。工具错误描述本次操作和现场，主控可以直接维护插件。主控理解用户对取消、只读和执行范围的要求，选择工具和参数。插件只从用户消息中提取仓库链接和会话标识供归属校验，不依赖用户的措辞决定操作。回收和从零开发另有预览或方案、后续轮次和 confirm 参数检查。源码范围、Git 归属、并发、预算和交接校验由中间层和工作槽执行。

## 封存会话紧急修复（新增入口）

面向已封存但未完成或审计未通过的槽位，在**原封存容器内用 `codex exec resume` 向同一会话追加续问**，不新建会话、不改写 `task*.final` 等封存记录。入口在面板「封存会话紧急修复」区域，也可用独立命令行或独立面板（`--remedy` 已开放 `GET/POST /emergency`）：

- `node plugin/emergency.mjs list [--batch 前缀] [--all]`：列出状态记录中封存且有问题的槽位；默认只列容器仍保留、可原地修复的项，`--all` 包含已释放容器。
- `node plugin/emergency.mjs inspect 批次前缀 槽位`：短暂启动容器核对归属、单会话文件、会话 ID/工作目录/调用数、Git 基线与独占范围，再停回封存状态；不改工作树。
- `node plugin/emergency.mjs run 批次前缀 槽位 [--prompt-file 文件] [--no-wait]`：在同会话内启动续跑并在前台等待结束（`--no-wait` 只启动，之后用 `status [runId] [--wait]` 收尾）；省略续问时按任务书、独占清单和封存问题生成默认续问。面板启动的修复由面板进程每 5 秒轮询收尾，不创建常驻后台子进程。
- 安全约束：仅接受带 `pirten.workspace.v2` 归属标签、名称/镜像/挂载/安全参数一致且 `prepared.cid` 匹配的已停止容器；要求单会话文件、`session_meta` 与工作槽一致、会话调用数不低于封存记录；任何偏离独占清单的已提交或未提交改动都会被拒绝。续跑完成后记录调用数、峰值、退出码、新增提交、未提交文件、越界文件、会话保留与 HANDOFF 变化，随后自动 `docker stop` 恢复封存。凭据只在内存中由 `emergency-run.ps1` 解密并经进程环境注入容器，不写入磁盘或记录。
- 并发：紧急修复与普通槽位共用 `limits.json` 当前账户上限。内置 `developer` 账号默认 2 路，核实额度并确认后可选择 4、8、16 或 32 路。占用包括活跃槽位和未结束紧急修复。达到当前上限时，新修复请求返回 `EMERGENCY_BUSY`，不会启动容器。记录保存在 `~/.dsh/state/pirten/emergency/<runId>.json`。

## 2.9.5 原会话保护

面板可暂停当前账户 24 小时，允许手动解除。此操作使用本机账户级等待机制，旧宿主可能显示为限流等待。不会修改服务器端的判卷、额度和并发。解除仅移除本机手动暂停，不解除限流或断流保护，不主动派发。新建会话可能影响原记录结算。已启动的原槽不足 18 次调用或计数未知时，恢复入口禁止另开工作槽，保留只读检查。已接手、已交付项目不可重复投递。下文所有历史接手操作均指新会话，不补原会话轮次。

## 2.9.6 通用项目接续

主控可以用 pirten_recover 检查失败项、合并已验收部分或接续剩余任务。普通项目再次中断时会核对上批的工作区、基线、账号、清单、启动记录及草稿摘要。明确未启动的项、未产生提交且现场干净的执行失败、已核实的传输中断草稿可以接续。发生 429、凭据风险、越界写入或交接状态不明时先保留现场。短会话仍保留原会话保护。

原基线中没有的文件按排他新建恢复，已有文件会比对 Git 对象。适配的 Rust 验收和 Python 接手批次联合验证沿用原流程。其他项目以 Git 审计和逐项交接为依据，结果中的 tests.ran=false 表示没有执行联合测试。主控可按项目实际需要补充验证。

## 2.9.3 接手进度

检查后，接手批次的进度跟随面板刷新。已分配、未启动、待复核和 Git 审计通过分开显示。点击接手批次可核对其明细，刷新不会续签补救回执或发起派发。

## 2.9.2 封存任务补救

关闭原聊天后，在网页选择原批次并点击“检查本批次”。也可独立运行 node plugin/dashboard.mjs --remedy，在 http://127.0.0.1:18734/ 查看。地址末尾加 # 和唯一的 6 到 64 位批次前缀可直接打开检查。独立面板仅开放封存任务补救（`POST /remedy`）、封存会话紧急修复（`POST /emergency`）和操作员暂停（`POST /operator-pause`），不提供账号切换或并发上限调整。命令行可用 node plugin/remedy.mjs inspect 批次前缀。检查不发模型请求。需要本地隔离库可读。

系统按工作区、原会话、Git 基线及任务清单核实归属，展示已接手工作槽的审计进度。不要将接手批次的调用计入原批次。原任务已有接手记录时不会重复派发。只有原恢复流程能够验证的未完成开发任务才生成有效期十分钟的回执，且需用户在界面明确确认。命令行对应操作为 node plugin/remedy.mjs resume 批次前缀 receipt值 validUntil值 --confirm。核实原任务仍有实际工作、未产生重复副作用且允许使用额度后才可执行。每次接续会启动新隔离工作槽，沿用原有验收、草稿、账户及限流检查，不开启旧容器，不绕过审计。未知状态、混合异常或未核实的成果须先由主控处理。

## 2.9.1 集中断流保护

本机协调进程使用 Node.js 内置 node:sqlite，已在 Node.js 26 验证。升级前让旧批次自然结束。保护仅适用于新版进程，不会回写历史审计或中止在途请求。新批次的 plan.json 记录插件版本和接口类别。

同一账号和接口默认在 60 秒内有 3 个独立工作槽发生解码、请求发送或响应连接中断时，暂停新派发。计时使用主机接收终态的时间。状态记录在用户目录 .dsh/state/pirten/transport.sqlite，按批次和槽位去重。可在同目录的 transport-policy.json 写入 {"threshold":3,"windowSeconds":60}，分别允许 2 到 32 和 5 到 3600。控制台能继续读取状态和交接。确认服务与账户可用、现有槽均已退出后，在面板选择“核对后解除暂停”。解除不会发出请求，不会解除 429 冷却。恢复时先核实未提交成果、已有提交、外部副作用与最新基线，只在已有授权内对未完成工作小批验证。不能根据计数、退出或 Git 通过宣称业务已完成。

仅因某个工作槽低于 18 次而暂停队列时，已启动的其他槽仍可各自完成一次有真实提交、验收依据的原会话复核。没有可复核成果、已封存、触发限流、预算异常或者断流时不自动追加。已结束的不同会话不合并计数。

本版配套 Codex CLI 插件 1.3.1。连续开发时，主控可以一次预检包含同文件依赖的任务。只有完全同名的写入才可分批接续，同批写入仍须独占。指定同时启动的分组不会偷偷串行。合并发布前必须逐项阅读交接，核对工具、预算和 Git 证据。达到交接预警且已验收的工作可以进入下一批，硬停止和缺少证据仍拦截。Codex CLI 通过独立 Git 索引验证补丁并用 next 接续，详见 [操作指南](codex/README.md)。

这里是现行插件的维护分支 `main`。DSH 自主选择隔离任务的并发数量。入口是 [plugin/native.mjs](plugin/native.mjs)。工作区根目录的同名旧项目和历史压缩包不属于本仓库的安装输入。

## 预算与证据

| 触发条件，先到者生效 | 工作槽处理 |
|---|---|
| 52 次或 140K 输入 | 限制扩读。连续 6 个输入样本递增、当前至少 120K 且按最近增幅预计再 5 次达到 180K 时提前预警 |
| 60 次或 160K | 允许短测试、补丁与 Git 收尾 |
| 68 次或 180K | 进入交接，保留补丁与 Git 核验 |
| 75 次或 210K | 只保留受限 Git 收尾及计数检查 |
| 86 次或 225K | 保护停止，阻止自动验收 |

按单次输入峰值判断，不能作为平台剩余额度承诺。信号来自 CLI 已落盘的用量，下一次大请求仍可能越线。没有在途工具时，连续 180 秒无进展会触发保护。工具运行中允许等待，但 600 秒无新用量也会停止，长编译应拆成可验证的阶段。没有可核验用量、日志截断或多份会话记录时，按用量异常处理。未配对的调用或返回阻止自动通过。工具调用配对仅证明观察到了返回，不代表命令成功。

主会话应优先读交接正文，逐一核实代码、Git 基线和测试证据。检查点只记录进度，不会自动续投、轮换会话身份或把超限视为成功。

每个启动过的工作槽在结束时生成 taskN.checkpoint.json，记录基线、提交、审计、工具待返回数与预算摘要。面板显示距保护停止的余量，预算检查点表示工作槽记录了交接阶段，主会话的判断另列。安装包内的工具脚本 python -B tools/sync_budget.py 用于检查预算副本一致性。修改 plugin/budget.py 后运行同一命令并追加 --write 重新生成。

## 通用取源

主会话调用一次 pirten_sync()，地址只从用户原话或已绑定的取源记录获取，工作槽不负责拉取。支持一次从一个或多个仓库取源，接受 GitHub、GitLab.com、Gitee 公开 HTTPS 两段式仓库链接。默认取远端 HEAD，链接可以附 #分支、标签或完整提交。无链接的 MAA 取源仍使用 dev-v2 精简快照和可选工具链准备。

例如“请并发研究 https://github.com/Poplar477a/document-intelligence-platform 和 https://github.com/IPADS-SAI/Mobiinfer-Android 如何结合，先分析接口”。主会话检查 source_required 后执行 pirten_sync。ready 后核对 repositories 和 PIRTEN-SOURCES.json，按实际目录预检并派发只读研究。仅取源不启动模型。单仓位于根目录，多仓使用 repos/序号-仓库名。快照固定提交，首次浅拉取可能下载较多数据。失败时不得改用旧基线。主会话报告排除项，快照不包含完整历史、子模块、链接、部分控制文件与敏感路径，LFS 仅保留指针。取源不设仓库数、普通文件数和总字节数上限。文件内容分块写入，大仓库需留足磁盘空间。网络、Git 和任务超时仍可能中断取源。

独立 Codex 版的用法见 [双模式指南](codex/README.md)。两个版本共用同一份取源逻辑，独立发布目录各自包含 public_source.py。

Linux 开发者可在同一用户下启动[本机测试账号面板](codex/README.md#本机测试账号面板)，导入 Pirten Free 或开发者计划 WebSocket 配置，供显式指定的 Codex Docker 任务使用。

## 已合并项目的离线复测

DSH 开发批次显示 `published=true` 后，可在原会话中单独调用 `pirten_result(verify="python-unittest")` 或 `pirten_result(verify="node-test")`。前者从仓库根目录的 `tests/` 按 unittest 规则发现 `test*.py`，后者递归运行该目录下的 `*.test.js`、`*.test.cjs` 和 `*.test.mjs`。只使用镜像和快照内已有的依赖。复测会执行项目代码，请在用户授权范围内使用。

查看 `projectTests.revision` 确认完整提交号，按 `projectTests.ok` 判断复测结论。至少一项通过且无失败、跳过或待办才算通过。空套件、超时或无法核验时也不能判为通过。外层 `ok` 表示工具调用状态。工作区按批次保存最近一次复测结果。普通状态和结果查询只展示与当前批次和版本匹配的证据，包括测试类型、时间、文件清单摘要、退出码和计数或失败原因。开始新复测时先作废旧结果。复测不改写交接正文、Git 审计、调用计数或已发布基线。

复测核对合并提交、父版本和解包文件清单，支持最多 10,000 个普通文件、总计 64 MiB。链接、子模块和导出时被改写的副本无法通过核验。DSH 在独立容器中取消源码副本的写权限，以 UID 65534 执行，设置 2 个 CPU、1 GiB 内存和 80 秒测试超时。项目复测、插件自身联合回归、Python 恢复复测和 Rust 联合测试均关闭容器外部网络，不挂载宿主目录。连接模型服务的工作槽仍沿用原有网络设置。

[Codex 插件](codex/README.md#候选版本离线验收)可以在暂存前复测整批补丁，使用 `verify` 单独查看结果，或用 `--verify` 要求本次测试通过后才执行 `apply`。

## 并发决策

开发与复核由 DSH 选择独立任务数量及工作池大小。预检返回 parallelCeiling。提交时可使用 `pirten_develop(usePlan=true, parallel=6)`，例如让 12 项互斥工作最多同时跑 6 项。复核支持 `pirten_review(topics, parallel=N)`。省略 parallel 时以任务数和可用上限为准，单批最多 32 项。下一批可以重新选择。实际同时运行数量还受账号和面板上限、其他批次占用及限流影响。

同时分组用 group={"size":4,"groups":8}，顺序分批用 batchSize=4。usePlan 复用本轮开发预检中的清单和分组。nextBatch 读取已登记的剩余清单。试跑用 stage=pilot 与 target，获准继续用 stage=approve，扩容用 stage=expand 与新 target。回归测试通过 count 选择规模，inherit 接续上一轮，resumeUnstarted 处理未启动项。

用户明确要求各组同时启动时保留分组语义。没有指定分组时，普通推进和重写均不强制套用 4×8。新项目仍须先确认方案，预检、交接、独占文件和 Git 审计仍生效。r2 路径清单以原导入提交为基准，当前版本摘要记录在 audit/main.tsv。

## 按任务定位

| 需要确认的行为 | 先读这些文件 |
| --- | --- |
| DSH 主智能体、原生工具与子智能体限制 | [native.mjs](plugin/native.mjs)、[preset.yml](plugin/preset.yml)、[dispatch-rules.md](plugin/dispatch-rules.md) |
| 会话绑定、并发、任务长度预检和工作区写入冲突 | [bindings.mjs](plugin/bindings.mjs)、[mediation.mjs](plugin/mediation.mjs)、[coordinator.mjs](plugin/coordinator.mjs) |
| 最新基线、交接判断和中断恢复 | [baseline.mjs](plugin/baseline.mjs)、[continuity.mjs](plugin/continuity.mjs)、[handoff.mjs](plugin/handoff.mjs)、[recovery.mjs](plugin/recovery.mjs)、[draft.mjs](plugin/draft.mjs) |
| Codex 隔离执行 | [core.mjs](plugin/core.mjs)、[isolation.mjs](plugin/isolation.mjs)、[prepare.py](plugin/prepare.py)、[isolated-run.ps1](plugin/isolated-run.ps1)、[slot.sh](plugin/slot.sh) |
| 调用计数、预算和审计 | [check_calls.py](runtime/check_calls.py)、[budget.py](plugin/budget.py)、[second-pass.py](plugin/second-pass.py)、[probe.py](plugin/probe.py)、[session_metrics.py](plugin/session_metrics.py) |
| Web 面板、账号和并发限制 | [dashboard.mjs](plugin/dashboard.mjs)、[dashboard.html](plugin/dashboard.html)、[view.js](plugin/view.js)、[codex-web.mjs](plugin/codex-web.mjs)、[codex-control.mjs](plugin/codex-control.mjs)、[accounts.mjs](plugin/accounts.mjs)、[limits.mjs](plugin/limits.mjs) |

### 哪些规则生效

- DSH 的工具简介来自 `plugin/dispatch-rules.md`。安装器将其填入 `plugin/preset.yml` 并与 `plugin/cordis.patch.yml` 合成注册配置。`plugin/SKILL.md` 用于同步已有的对应技能。
- Codex 每个槽位的规则由 `plugin/worker-AGENTS.md`、`plugin/worker-SKILL.md` 渲染。槽位使用自己的交接文件。DSH 阅读正文后作出判断，执行长度单独用于调度。
- `runtime/check_calls.py` 是镜像内计数器的源码副本。运行时由 vault 将脚本复制到工作容器。单独修改这里的副本不会自动更新容器。
- `plugin/` 保留原相对路径，供安装器、动态导入和跨语言脚本使用。`verify-*` 等独立复验脚本有各自前置条件。真实派发入口和本地测试应当分开使用。

## 从干净副本开始

建议 Windows 使用浅目录，例如 `F:\psrc`。需要 Python 3、Git、PowerShell 7 和支持当前测试 API 的 Node.js。完整回归需要可用的本地 Docker 引擎与预置镜像。测试环境使用 Node.js 26、Python 3.13 及 Codex CLI 0.180.0。

```powershell
python -B tools/verify.py --prepare
Set-Location plugin
npm run check
```

第一步校验发布快照并离线还原随附的 zod 3.25.76，不覆盖内容不一致的本地文件；修改受管文件后用 `python -B tools/verify.py --write` 重算 `audit/main.tsv` 摘要再校验。`npm run check` 先对入口做 `node --check` 语法门禁再运行 `npm test`；`npm test` 由 package.json 明确列出测试，不请求模型。`smoke.mjs` 等单独脚本可能发起真实请求，请勿批量执行所有脚本。

Linux 上可用 [Codex 开发镜像](codex/README.md#linux-开发与离线验证) 运行离线容器测试。在 `plugin` 目录执行 `PIRTEN_TEST_IMAGE_ID="$(docker image inspect --format '{{.Id}}' pirten-codex:1)" npm test`。仅这些测试使用指定的本地镜像 ID，禁止拉取镜像，保持断网。生产工作槽和验收容器继续使用原有固定镜像。资源限制还取决于 Docker 引擎和宿主内核的 cgroup 支持。

### 运行环境与已知边界

- 需要 Node.js **>= 22.5**（`transport.mjs` 使用内置 `node:sqlite`；Node 22.x 会打印一次 `ExperimentalWarning`，不是故障）。`package.json` 的 `engines` 与 `install.ps1` 的版本检查会拦截更低版本；`native.mjs` 使用当前 Node 的 `process.execPath` 启动 coordinator/dashboard，不再依赖固定安装盘符。
- `native.mjs` 启动的 dashboard 会把启动错误或非零退出写入插件目录 `dashboard.log`（含最近 1500 字 stderr），便于排查面板不可用。
- 断流保护记录在 `~/.dsh/state/pirten/transport.sqlite`（写入路径启用 WAL，读取路径只读且不建表）；闩锁需人工核对服务与账号后在面板解除，不会自动重投旧请求。策略文件损坏时面板显示 `TRANSPORT_POLICY_INVALID` 并保持 fail-closed。
- 封存会话紧急修复与普通槽位共享账户并发上限；它不会修改 `task*.final` 等封存记录，结果记录在 `state/pirten/emergency/`。原会话过短时自动补救仍禁止转为新会话。
- 归档/合并前会在容器内扫描提交差异与未提交改动的高置信度敏感内容（私钥、平台 token、JWT、凭据赋值、Authorization 字面量、签名 URL）；只把规则码与 `patchSha256` 写入指标，不回显命中文本。命中时槽位 `gitAudit=review`、`flags` 含 `secret_found`、`error.code=CONTENT_REVIEW`，不会被自动归档或合并，保留容器待人工复核。
- 错误与状态输出统一经 `safety.mjs` 的 `redact()` 脱敏：匹配前会做 NFKC、去除零宽字符并最多还原 4 层 JSON 字符串转义，同时保留原文偏移以准确替换；覆盖私钥块、平台 token、JWT、Authorization/Cookie、签名 URL、凭据赋值、邮箱/电话/身份证/IP，且不改变未命中文本。可选 `~/.dsh/state/pirten/redaction.json` 增加自定义 `terms`（≤64，最长 128 字）与 `patterns`（≤32，最长 256 字，忽略大小写）；坏 JSON、非法正则或超限条目会被忽略并计数，不阻塞调用。输出始终截断到 1600 字符。
- `public_source.py` 和 `project-check.py` 的 DSH 与 Codex 副本由 `python -B tools/sync_budget.py` 一致性检查（`--write` 可从 DSH 副本同步）。

部署时在上述 plugin 目录运行 `./install.ps1`，会备份并更新当前用户的 DSH 配置。需要已有 DSH 桌面环境、隔离仓库和镜像。安装器不初始化账号或镜像，镜像摘要见 `plugin/isolation.mjs`。项目不包含用户凭据、业务工作树、DSH 与 Codex CLI 本体、Docker 镜像。

## 分支边界

| 分支 | 用途 |
| --- | --- |
| `main` | 现行 DSH 与 Codex 插件、计数器、测试、离线依赖和核验工具 |
| `reference/platform` | Windows 宿主和镜像构建源码、两版初始化脚本、技能与注册快照。包含旧的部署选项，不代表当前工作容器网络策略 |
| `fixtures/telemetry` | 遥测实验的完整 Git 树，含 budget 分支的原版单测。其 `probe.py` 与插件同名，职责不同 |
| `fixtures/telemetry-base` | 上述遥测实验的原始基线 |
| `archive/legacy` | 旧 MCP 实现、旧预设与原有历史实验文档。仅作回溯 |

各分支为分离的快照，只有两个遥测版本保留了父子关系。不要把参考分支合并进 main 来补依赖。若从 bundle 克隆，使用 `git branch -a` 查看全部分支，使用 `git show origin/reference/platform:README.md` 读取参考说明即可。仓库初始导入用中性提交身份，源目录没有可继承的插件提交历史。

## 对照和校验

[旧包路径索引](audit/r2-paths.tsv) 逐项保存 r2 的 769 个有效载荷文件。感叹号后为依赖压缩包内路径。[遥测对照](audit/telemetry.tsv) 标出补齐的分支文件和 Git 模式。使用完整 Git 副本执行 `python -B tools/verify.py --all` 核对所有映射、两个遥测树及其可执行位。已编辑的副本会因摘要不同而校验失败：开发期间用 `--write` 更新摘要，提交前再跑一次无参数校验与 `tools/sync_budget.py`。
