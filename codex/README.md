# Pirten for Codex 1.3.1

面向 Windows 的独立 Codex 插件。Codex 主会话理解需求、拆分任务、排障、审阅交接和回收补丁。执行端使用独立 codex exec，禁用子代理。无需额外编排服务。插件由技能触发，不会全局拦截其他 Codex 会话，也不包含 Web 面板和账户导入功能。目录遵循 [OpenAI 插件打包说明](https://developers.openai.com/plugins/build/plugins)。

本插件采用 [MIT 许可证](plugins/pirten/LICENSE)。

## 新对话从这里开始

首次使用请在会话中选用 Pirten 技能。主会话先读 [新对话初始化指南](plugins/pirten/skills/pirten/START.md)。直接说明业务目标、项目来源和授权范围即可。

## 1　安装一次

完整解压到长期保留的目录，在含 install.ps1 的目录打开 PowerShell 7。需要 Git、Python 3.11+ 和带 plugin 命令的 Codex CLI。以普通用户安装到当前 Codex 配置。先检查版本，再执行安装。CLI 若不支持下列子命令，请先换用支持本地市场的版本。

~~~powershell
python --version
git --version
codex --version
codex plugin marketplace --help
.\install.ps1
$Tool = Join-Path $PWD 'pirten.ps1'
$Repo = 'F:\Projects\your-repo'
~~~

将 $Repo 改为实际业务 Git 根目录。重开 Codex 会话，在插件选择器中启用 Pirten。宿主沙箱如需授权访问插件、状态目录或 Docker，请按实际命令授权。没有修改主会话模型或全局权限。若只想离线验证，可跳过安装、凭据和真实派发，直接在解压目录运行 tests 下的脚本。

## 公开仓库取源

已有本地项目可以跳过。只有链接时由主会话先在宿主创建一个新的 Git 快照，再选择 Docker 或本机执行。目标的父目录必须已存在，目标本身必须不存在。每个地址单独传参，含 # 时保留引号。

~~~powershell
$Repo = Join-Path $HOME 'mobile-research-01'
& $Tool --repo $Repo source 'https://github.com/Poplar477a/document-intelligence-platform' 'https://github.com/IPADS-SAI/Mobiinfer-Android'
if ($LASTEXITCODE) { throw 'Source import failed' }
Get-Content (Join-Path $Repo 'PIRTEN-SOURCES.json')
git -C $Repo status --short
~~~

仓库地址列表过长时，可以从标准输入读取 JSON 字符串数组，避开 Windows 命令行长度限制。在本目录运行 `Get-Content -Raw ./urls.json | python -B ./plugins/pirten/scripts/pirten.py --repo $Repo source -`。两种方式使用相同的地址检查。

支持一次从一个或多个仓库取源，接受 GitHub、GitLab.com、Gitee 公开 HTTPS 两段式仓库地址，默认取远端 HEAD，也可追加 #main、#版本标签或 #完整提交哈希。不接受私服、私有凭据、跳转和任意 Git 协议。首次浅拉取仍可能下载较多数据。单仓库展开到根目录，多仓库按 repos/序号-仓库名 分开。来源清单记录每个实际提交、路径、普通文件数及排除数量。不设仓库数量、普通文件数量或快照总体积上限。请为 Git 对象、快照和临时归档预留磁盘空间。排除链接、子模块、部分敏感路径、工具配置和 .gitattributes，不展开 LFS。使用前检查排除项及业务依赖，快照不等于完整克隆，不保留上游历史或远端。更新时使用新目录并核对旧成果。取源由宿主运行 Git，不需要模型凭据，不自动启动模型。

## 2A　Docker 隔离（推荐）

启动 Docker Desktop 的 Linux 容器引擎。只接受本地命名管道或 Unix socket。已有可信镜像 pirten-airgap-box:local 可跳过构建并改用该名称。否则在解压目录构建，首次需要联网，Dockerfile 的 CLI 版本可用 --build-arg CODEX_VERSION=版本号 指定。预置镜像 ID 仅对应原开发机，其他机器务必使用下方参数固定本机 ID。

~~~powershell
docker build -t pirten-codex:1 .
if ($LASTEXITCODE) { throw 'Build failed' }
$Image = docker image inspect --format '{{.Id}}' pirten-codex:1
if ($LASTEXITCODE) { throw 'Image missing' }
& $Tool --repo $Repo --image $Image init docker
& $Tool --repo $Repo doctor
& $Tool --repo $Repo smoke
~~~

每槽启动一个临时容器，标准输入传递快照，无宿主目录或 Docker socket 挂载。真实执行允许 bridge 联网，容器内 Codex 用 danger-full-access，安全边界依靠 Docker。离线 smoke 禁网。镜像或引擎失效会停止，不会切换本机。只使用可信引擎、镜像和源码，联网容器仍能访问可达服务。业务编译器和依赖需预装进镜像。镜像升级后重新固定 ID。

## 2B　无 Docker 的本机执行

只用于可信项目。确保 Windows PATH 能找到 codex.exe、Git、Python 及项目工具链。此模式不提供文件读取隔离，不能保证工作区外文件不可见。仍使用 workspace-write 和每槽独立临时 Git 仓库，避免直接共享写入。Windows 沙箱策略可能限制网络和部分编译命令。

~~~powershell
& $Tool --repo $Repo init local
& $Tool --repo $Repo doctor
& $Tool --repo $Repo smoke
~~~

两个模式任选其一。切换时等本批结束，再按目标模式执行 init、doctor、smoke。init 保留并发上限。doctor 检查 CLI 参数，credentialPresent 只代表找到凭据。smoke 两项均为 review 且 pendingReview 为 true 即通过，验证的是快照、CLI 版本、Git 和补丁传输，无模型请求，不改业务仓库。

## 3　真实派发之前

只对获准提交给 Pirten 用于训练和许可的代码启用。工作槽能读取整个已提交快照。检查敏感信息、个人数据及第三方权限，正则扫描不能代替人工判断。不要在对话、命令参数、计划或 Git 中放密钥。用交互式 PowerShell 单独录入，Windows DPAPI 按当前用户加密存储。若当前进程已配置 PIRTEN_API_KEY，优先用它。主会话与工作槽不共用登录配置。预设在 plugins/pirten/profiles/worker.toml，使用 free.pirten.com/v1、Responses HTTP、gpt-6.3-astra、高推理强度，使用前核对账号支持的接口及模型。

~~~powershell
& $Tool credential
& $Tool --repo $Repo doctor
& $Tool --repo $Repo limit 2
~~~

按真实账户权限设置 1 到 32 的任意整数，默认 2。允许 32 时可执行 limit 32。主会话自行选择计划并发，实际取计划值、任务数、仓库上限的最小值。一个用户同时只跑一批，其他程序的占用需要自行预留。并发过大时减少并发或分批。

在 Codex 中可直接说「用 Pirten 检查这个项目的最小修改方案。先读上一批交接，按独立文件划分，可并行项由你决定。先给我预检结果，暂不派发。」确认后说「按刚才计划执行，检查每份交接和补丁，先不要合入。」新项目先确认需求并建立至少含一个普通文件的初始提交。小任务由主会话完成。

## 4　手工预检、监控与合并

示例计划是两个独立 Python 任务，仅演示格式。复制到仓库外，改为实际任务，每项指定独占文件和具体测试。任务和验收分别至少 10 个字符，验收含测试、验证、test 或 check。路径使用正斜线，限字母数字、下划线、点和连字符。工作树必须干净，快照只含 HEAD，不含历史和未跟踪依赖。拒绝子模块、链接、.env 系列、.agents、.codex、敏感文件和导出缺失。同一批次共享一份只读源归档，按槽流式传输，各槽独立解包。并发不再按归档体积限流。可用磁盘、内存、网络和命令超时仍影响实际容量。每槽补丁最多 4 MiB。

~~~powershell
$Plan = Join-Path $HOME 'pirten-plan.json'
Copy-Item .\examples\plan.json $Plan -Confirm
& $Tool --repo $Repo plan $Plan
~~~

核对计划和基线后才执行 run，实际消耗额度。run 同步等待，可在另一终端设置相同的 $Tool 和 $Repo 后用 status 看进度。

~~~powershell
& $Tool --repo $Repo run $Plan
& $Tool --repo $Repo status
$Review = & $Tool --repo $Repo handoff | ConvertFrom-Json
$Review.handoffs
$Profile = (& $Tool --repo $Repo doctor | ConvertFrom-Json).profile
$BatchDir = Join-Path (Split-Path $Profile) $Review.batch
Get-ChildItem -LiteralPath $BatchDir -Filter '*.patch' | ForEach-Object { git apply --stat $_.FullName }
~~~

在本机审阅每份 patch 正文和实际测试证据。review 只是待审。全部通过且授权合入后单独执行以下命令。应用会暂存，不会自动提交或推送。检查暂存差异并运行项目回归，通过后再提交。

~~~powershell
& $Tool --repo $Repo --batch $Review.batch --receipt $Review.receipt apply
git -C $Repo diff --cached --check
git -C $Repo diff --cached --stat
~~~

## 同文件分阶段接续

计划中多个任务需要修改同一路径时，按原顺序分阶段执行。plan 返回 waves、dependencies 和当前阶段实际并发上限。编号从 1 开始，相对于本次待办清单。不同路径仍可并行。大小写歧义、文件与目录冲突、同文件重复目标会被拒绝。每一阶段均需审查。run 不会自动启动下一阶段。

handoff 返回 remaining、验收要求和审计证据。主控核实完成后，按原授权执行 apply。插件先在独立 Git 索引重放整批补丁，再检查真实暂存树。主控仍需执行项目回归。验收通过且允许提交时，在原基线上提交本批改动。仅在有剩余任务且授权有效时执行下一步。

~~~powershell
& $Tool --repo $Repo --batch $Review.batch --receipt $Review.receipt next
~~~

下一阶段要求工作树干净，最新提交的唯一父提交为原基线，当前提交树与审计树完全相同。复查交接、补丁、队列摘要、模式和镜像。短会话或异常不能直接推进队列。基线有变化时保留成果，由主控重新核实未完成项。每次接续读取新批次的交接和回执。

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

独立执行器每个工作槽使用临时的专属配置。运行时只启用随包提供的 PreToolUse 钩子，要求 CLI 支持 --dangerously-bypass-hook-trust，仅在隔离出的临时 Git 副本中使用。不得将该参数写入日常全局配置。Windows 特殊字符路径可能被拒绝。运行中用 status 看每槽 budget，callsToStop 和 inputToStop 是距离保护停止的估算。工作槽检查点文件 taskN.checkpoint.json 和任务计划一样包含业务内容，应当按源码保护。

## 5　失败与接续

单机 CLI 使用独立的用户目录 .pirten-codex，Docker 与本机模式共享该目录下的保护状态。默认在 60 秒内 3 个不同工作槽报告解码、发送或连接中断时，阻止后续批次。可通过该目录 transport-policy.json 的 threshold 和 windowSeconds 调节，默认值分别为 3 和 60。status、doctor 与 handoff 报告 transportHold。排查后仅在获得恢复授权时执行 resume-transport confirmed。此操作不重投任务，也不解除限流。CLI 和 DSH 账号配置独立，暂停状态不跨客户端同步。

- 每槽新会话及独立 CODEX_HOME。规则要求 68 次或 180K 输入时交接，监控按本地会话记录估算，不能保证与平台计数一致。低于 18 次标记 short，暂停尚未启动的任务。禁止为凑数重发。没有通过率保证。
- RATE_LIMIT 暂停后续真实批次。核实平台已恢复后执行 & $Tool --repo $Repo resume-quota confirmed。不会自动重试或换号。
- 调度器意外退出且确认没有在途进程时可执行 & $Tool --repo $Repo recover。它必须获得全局锁，仅标记最新批次尚在运行或排队的任务，不启动模型，不清理目录，不合并代码。锁被占用时返回 BUSY。已落盘的检查点和补丁可供审阅，未传回的临时修改无法保证恢复。
- handoff 会返回上一批引用、基线变化和每项证据。再次派发前核验已读回执及补丁摘要。即使基线变化，已通过路径与敏感信息检查的补丁仍留在批次目录，仅供复核。
- BASE_CHANGED 或 DIRTY_REPO 时保留现有工作，先检查基线和用户改动。先读 handoff，确认需要接续后，把未完成的内容和已验证结论写入新计划，再执行 & $Tool --repo $Repo --batch $Review.batch run $Plan。新批只继承最新已提交源码，未应用的补丁不会自动带入。部分失败时整批禁止 apply，先逐份人工审查和恢复有效成果。
- 状态在用户目录 .pirten-codex 下按仓库绝对路径哈希分开，doctor 返回 profile 路径。任务书、交接及补丁以明文留作审计。妥善保护，不要打包上传。异常终止后先检查 status 和真实进程，勿按名称批量清理。BUSY 表示另一批仍持有锁。

## 6　离线验收

~~~powershell
python -B tests/test_dispatch.py
python -B tests/test_source.py
python -B tests/cli_budget.py
python -B tests/smoke.py local
python -B tests/smoke.py docker
~~~

cli_budget.py 使用临时 Git 目录、真实 CLI 和本机回环模拟响应。预期观察到 hook notice True 和 HANDOFF_INCOMPLETE，表示越界工具被拦截且未生成交接时不能通过。最后一项使用开发机预置镜像 ID。其他机器使用上面的 2A 命令验证自建镜像。测试不验证平台登录、真实推理、计费、Windows 沙箱内编译或 32 路吞吐。
