# Pirten for Codex

[安装与升级](../docs/editions.md) · [终端命令](../docs/editions/terminal.md) · [恢复会话](../docs/session-retention.md) · [常见问题](../docs/troubleshooting.md)

在 Codex 新会话中选用 Pirten 技能，说明仓库、允许修改的文件和验收标准。只想看计划时，明确说「先预检，暂不派发」。

手动操作请从**解压根目录**开始。下文使用 PowerShell 7。Linux 的初始化命令见[首次预检](../docs/editions/terminal.md#首次预检)，后续使用 `./codex/pirten` 和相同参数。

## 1. 准备仓库

指定有初始提交且工作树干净的 Git 根目录。每个工作槽都能读取已提交的快照，未跟踪文件不会带入。请先核对代码授权、敏感文件和依赖。

~~~powershell
$Tool = Join-Path $PWD 'codex/pirten.ps1'
$Repo = 'F:\Projects\your-repo'
git -C $Repo status --short
~~~

<details>
<summary>只有公开仓库链接时，先创建本地快照</summary>

`source` 支持 GitHub、GitLab.com 和 Gitee 的公开 HTTPS 仓库，可指定分支、标签或完整提交号。目标目录必须尚不存在，父目录必须存在。

~~~powershell
$Repo = Join-Path $HOME 'pirten-project'
& $Tool --repo $Repo source 'https://github.com/owner/project#main'
~~~

多个链接可逐个传参，也可用 `Get-Content -Raw ./urls.json | & $Tool --repo $Repo source -` 传入 JSON 字符串数组。核对 `PIRTEN-SOURCES.json` 中的提交和排除项。快照不保留上游历史，不展开 LFS、子模块和链接。

</details>

## 2. 选择执行方式

**Docker**　使用本地 Linux 容器引擎。首次构建需要联网。已有可信镜像时可以跳过构建，将镜像名换成自己的。

~~~powershell
docker build -t pirten-codex:1 ./codex
if ($LASTEXITCODE) { throw '镜像构建失败' }
$Image = docker image inspect --format '{{.Id}}' pirten-codex:1
if ($LASTEXITCODE) { throw '找不到镜像' }
& $Tool --repo $Repo --image $Image init docker
~~~

每槽一个容器，通过标准输入接收快照，不挂载宿主目录或 Docker 套接字。实际执行允许联网，容器内 CLI 使用 `danger-full-access`。请使用可信镜像并提前装好项目依赖。

**本机模式**　仅限可信项目。改用 `& $Tool --repo $Repo init local`。各槽使用独立临时 Git 目录，仍可能读取仓库外的文件。此模式不支持面板账号、容器封存或 Docker 候选验收。

两种模式初始化后都可以做离线检查。`smoke` 的两项结果应为 `review`，且 `pendingReview` 为 `true`。它不调用模型，也不修改业务仓库。

~~~powershell
& $Tool --repo $Repo doctor
& $Tool --repo $Repo smoke
~~~

## 3. 配置账号与计划

以下示例使用 Docker 面板账号。运行 `& $Tool panel`，依次输入 `import`、`accounts`、`switch`，按提示导入并切换。`--account` 与旧参数 `--web-account` 等效。

使用环境凭据时省略 `--account`。Windows 还可在交互终端用 `& $Tool credential` 单独录入。凭据文件请留在仓库外。

将[示例计划](examples/plan.json)复制到仓库外，按实际需求修改。每项填写 `task`、`files` 和 `acceptance`，任务和验收各至少 10 个字符。验收写明测试或验证命令。路径使用相对路径和正斜线。

~~~powershell
$Plan = Join-Path $HOME 'pirten-plan.json'
Copy-Item -LiteralPath .\codex\examples\plan.json -Destination $Plan -Confirm
~~~

编辑并保存后预检。查看返回的 `base`、`parallel`、`waves` 和 `dependencies`。`plan` 不发起模型请求，也不保存本次命令行选项。

~~~powershell
& $Tool --repo $Repo --account doctor
& $Tool --repo $Repo --account plan $Plan
~~~

### 查看批次和并发

- 仓库默认并发为 2，可用 `& $Tool --repo $Repo limit 8` 调整。实际并发取计划、账号、仓库与本阶段独立任务数中的最小值。
- 同一文件的修改按顺序分阶段执行。`currentItems` 对应原计划编号，`task1` 等名称只在本批次内有效。
- 面板只显示当前账号关联的 Docker 批次。其他任务可用 `& $Tool --repo $Repo status` 查询。暂停网页刷新不会暂停派发。

## 4. 派发与审阅

**确认范围和费用后再运行。** `run` 会发送任务和相关上下文，等待本阶段结束。默认推理强度为 `high`，需要 `ultra` 时在 `plan` 和 `run` 前都加 `--effort ultra`。

~~~powershell
& $Tool --repo $Repo --account run $Plan
~~~

先确认批次已结束。`handoff` 会生成回执，面板浏览不会。逐槽核对交接正文、改动文件、补丁和调用计数。`review` 表示待审。

~~~powershell
$Review = & $Tool --repo $Repo handoff | ConvertFrom-Json
$Review.handoffs
$Review.evidence
$ConfigPath = (& $Tool --repo $Repo doctor | ConvertFrom-Json).profile
$BatchDir = Join-Path (Split-Path $ConfigPath) $Review.batch
Get-ChildItem -LiteralPath $BatchDir -Filter '*.patch'
~~~

## 5. 验收与暂存

Docker 模式可在只读、断网的独立容器中测试整批候选改动。`verify` 不修改工作树或暂存区。

~~~powershell
& $Tool --repo $Repo --batch $Review.batch --receipt $Review.receipt verify python-unittest
~~~

| 运行器 | 测试范围 |
| --- | --- |
| `python-unittest` | `tests/` 下的 `test*.py`，含无 `__init__.py` 的子目录 |
| `node-test` | `tests/` 下的 `*.test.js`、`*.test.cjs`、`*.test.mjs` |

候选树最多 10,000 个普通文件、64 MiB，测试限时 80 秒。`projectTests.ok` 要求至少一项通过，且没有失败、跳过或待办。

确认允许暂存后再执行下列命令。`--verify` 会重新运行测试，未通过时退出码为 2，暂存区保持原样。普通 `apply` 只检查和暂存补丁，不运行项目测试。两者都不会提交或推送。

~~~powershell
& $Tool --repo $Repo --batch $Review.batch --receipt $Review.receipt --verify python-unittest apply
if ($LASTEXITCODE) { throw '暂存未完成，请检查验收结果' }
git -C $Repo diff --cached --check
git -C $Repo diff --cached --stat
~~~

## 6. 接续下一阶段

仅在 `remaining` 大于 0、当前阶段已验收并获准提交后继续。最新提交必须以原基线为唯一父提交，提交树与暂存时核验的树一致，工作区干净。`next` 会使用模型额度。

~~~powershell
& $Tool --repo $Repo --account --batch $Review.batch --receipt $Review.receipt next
~~~

每个新批次都要重新读取交接。遇到受阻或短会话，请先查[恢复条件](../docs/session-retention.md)。
