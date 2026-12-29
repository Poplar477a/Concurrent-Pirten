## 终端操作

终端面板使用 Node.js 22.5 以上的内置模块，无需安装 npm 依赖。调度还需要 Git、Python 3.11 以上和支持本地市场的 Codex CLI。三个 Codex 版本共用下列命令。从解压根目录运行，Windows 把 `./codex/pirten` 换成 `.\codex\pirten.ps1`，禁止执行的 Linux 挂载点可用 `sh codex/pirten`。

| 要做的事 | 命令 |
| --- | --- |
| 查看交互菜单和概览 | `./codex/pirten panel` |
| 读取一次状态或每两秒更新，按 Ctrl+C 停止 | `./codex/pirten panel show` 或 `./codex/pirten panel watch` |
| 列出或切换账号 | `./codex/pirten panel accounts` 和 `./codex/pirten panel switch 2` |
| 设置当前账号的后续并发上限 | `./codex/pirten panel limit 8` |
| 暂停或解除手动暂停 | `./codex/pirten panel pause` 和 `./codex/pirten panel resume` |
| 查看第 1 个批次的槽位 | `./codex/pirten panel batch 1` |
| 查看该批次第 7 槽任务书或交接 | `./codex/pirten panel task 1 7` 和 `./codex/pirten panel handoff 1 7` |
| 查看本机最近 128 个会话 ID | `./codex/pirten panel sessions` 或 `./codex/pirten sessions` |
| 阅读最近调用与仓库列表 | `./codex/pirten panel history` 和 `./codex/pirten panel repos` |

在交互菜单输入 `import`，按提示填写官方 .sh 文件路径、备注和已确认的实际额度。也可运行 `./codex/pirten panel import "/路径/示例.sh" "开发账号" 8`。脚本大小上限为 128 KiB，仅作为文本读取。凭据文件请保存在仓库外。备注只接受 1 至 24 个汉字、英文字母、数字或空格。首次导入后请单独切换。非交互修改设置需要在命令末尾加 `--confirm`。序号从 1 开始，批次按活动状态和时间排序，操作前先刷新。

## 调度与交接

面板账号仅供 Docker 模式显式使用。先根据需要构建本地可信镜像并初始化业务 Git 根目录。以下为 Linux 示例。

~~~sh
docker build -t pirten-codex:1 ./codex
image=$(docker image inspect --format '{{.Id}}' pirten-codex:1)
repo=/path/to/your/repo
./codex/pirten --repo "$repo" --image "$image" init docker
./codex/pirten --repo "$repo" --account doctor
./codex/pirten --repo "$repo" --account --effort ultra plan codex/examples/plan.json
~~~

Windows 可用 PowerShell 7 执行以下命令。

~~~powershell
docker build -t pirten-codex:1 ./codex
$Image = docker image inspect --format '{{.Id}}' pirten-codex:1
$Repo = 'F:\Projects\your-repo'
.\codex\pirten.ps1 --repo $Repo --image $Image init docker
.\codex\pirten.ps1 --repo $Repo --account doctor
.\codex\pirten.ps1 --repo $Repo --account --effort ultra plan codex/examples/plan.json
~~~

请把路径换成自己的 Git 根目录。`--account` 兼容旧写法 `--web-account`。`doctor` 与 `plan` 不能确认远端权限、余额或吞吐。仓库并发上限通过 `--repo <路径> limit 8` 单独调整。实际并发还受账号、计划与本阶段独立任务数限制。仅在确认任务范围和费用后执行 `run` 或 `next`。实际派发会向模型服务发送任务及相关上下文。只使用可信的工作仓库和本地 Docker 引擎。

面板只显示当前账号关联的 Docker 批次。使用 `--repo <路径> status` 可检查其他调度记录。`panel handoff` 只读，不生成正式回执。用 `--repo <路径> handoff` 分别核对正文、补丁和计量后再决定是否合入。手动暂停最多 24 小时，解除时保留限流和断流保护，不会自动派发。

## 6 小时封存与 128 条会话 ID

新 Docker 实际任务在容器停止后封存 6 小时，补发收尾后重新计时。容器中保存工作副本和原始对话，须留足磁盘并限制 Docker 访问权限。Web、交互菜单和 `panel watch` 启动时与每分钟检查清理。普通 `run` 前也检查。没有常驻进程时可运行 `./codex/pirten prune`。到期后拒绝恢复，清理可能稍后完成。运行中或身份不符时不会强删。自行清理 Docker 会提前丢失现场。

`~/.pirten-codex/recent-sessions.json` 跨仓库、账号汇总最近 128 个不同的工作槽 ID。按登记时间倒序，重复 ID 置顶。容器释放后仍保留，按数量轮换。Docker 和 local 都记录已核实的 ID，包括失败的槽位。local 不保留工作目录。离线 smoke 不产生会话。ID 无法代替容器或账号凭据。Linux 面板密钥另有 6 小时有效期。

先用 `./codex/pirten --repo "$repo" handoff` 核对原文、补丁与计量，取得 `batch` 和 `receipt`。确认允许使用额度后，尚未暂存的最新 Docker 批次可对一个受阻或短会话槽位显式补发一次。以下以原面板账号下的第七槽为例。原任务使用环境凭据时，省略 `--account` 并自行核对原账号。

~~~sh
./codex/pirten --repo "$repo" --account --batch "$batch" --receipt "$receipt" emergency task7
~~~

补发复用原容器、原仓库基线与原会话，沿用原任务书并累计原调用数。新审阅批次的 `task1` 通过 `parent.slot` 指向原槽，原交接和审计保留。请重新读取新批次交接并核对补丁。过期、会话缺失、工作树不干净或证据不符时停止，不自动改开新会话。

## RC2 敏感结果保护

RC2 新建隔离工作槽会在工具结果进入下一次模型请求前执行格式筛查。命中时返回安全提示，工作槽可缩小读取并用短文本 REDACTED 写示例后继续。主指挥会话与旧封存槽保持原规则。筛查存在误报与漏报，不能保证上游不会拒绝请求。明确上游凭据拒绝时，紧急补发入口要求先核查原因，不重复发送未处理的历史。
