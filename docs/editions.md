# Pirten 1.0.0-rc1 四个版本

2026 年 12 月 29 日发布的候选版本，下载入口见[预发布说明](releases/1.0.0-rc1.md)。四个 ZIP 统一使用整包版本号 1.0.0-rc1。Windows DSH 组件保持 2.9.7，三个 Codex 包内的插件组件保持 1.3.1。压缩包内有各自的 README，解压后请保留目录结构。组件版本与本地插件缓存匹配，文件摘要以同批的 `Pirten-SHA256SUMS.txt` 为准。

| 版本 | 入口 | 使用范围 |
| --- | --- | --- |
| Windows DeepSeekHarness | `.\plugin\install.ps1` | 原生 DSH 插件、面板、封存和同会话修复，含离线 Zod |
| Windows Codex CLI-Web | `.\codex\pirten.ps1 web` 或 `.\codex\pirten.ps1 panel` | 本机 Web、完整终端操作，凭据保存在当前用户的 DPAPI 加密文件中 |
| Linux Codex CLI-Web | `./codex/pirten web` 或 `./codex/pirten panel` | 本机 Web、完整终端操作，面板账号使用内核密钥环 |
| Linux Codex CLI-CLI | `./codex/pirten panel` | 纯终端操作，无浏览器页面、面板服务和 Web 启动模块 |

首次安装 Codex 插件，在包根目录运行 `./codex/install.sh` 或 `.\codex\install.ps1`，再重开 Codex 会话。Linux 解压位置不允许直接执行时可用 `sh codex/install.sh` 和 `sh codex/pirten`。开发者计划当前测试账号上限和已确认额度均为 32。其他账号、其他仓库和既有批次的上限不会自动提高。并发还取决于仓库限额、计划和本阶段独立任务数。

## 查看最近会话

以下命令无需启动网页，Windows 用 `.\codex\pirten.ps1` 替换 `./codex/pirten`。终端菜单可以直接输入 `sessions`。

~~~sh
./codex/pirten panel sessions
./codex/pirten sessions
./codex/pirten panel batch 1
./codex/pirten prune
~~~

第一条列出本机 Codex 工作槽的最近 128 个不同 ID，第二条以 JSON 输出相同索引。第三条检查当前面板账号最近批次的计量、交接、审计与封存期限。最后一条检查已到期的 Docker 容器，返回释放、等待、失败三类计数，不发起模型请求。

| 数据 | 位置和生命周期 |
| --- | --- |
| Codex 工作槽 ID | `~/.pirten-codex/recent-sessions.json`，同一系统用户的 Codex 版本跨仓库、账号共享。Docker 和本机模式都登记 |
| DSH 工作槽 ID | `~/.dsh/state/pirten/recent-sessions.json`，单独维护 128 条。PowerShell 可用 `Get-Content "$HOME/.dsh/state/pirten/recent-sessions.json" -Raw` 读取 |
| 工作现场 | 新 Codex Docker 实际任务在容器停止后封存 6 小时。DSH 延续原有封存规则。修复结束后重新计时。Codex 本机模式仍清理临时目录，离线 smoke 不产生会话 |
| 账号与凭据 | Linux 面板导入的密钥最长有效期另计 6 小时，重启可能提前失效。会话登记不延长凭据有效期 |
| 批次证据 | 交接、补丁、调用检查点和审计记录独立保存。状态列表最多解析 128 份批次文件，与会话 ID 索引分别计数 |

ID 按登记顺序排列，最新在前。同一 ID 再次登记会置顶，第 129 个不同 ID 挤出最旧的一条。最近记录没有 6 小时过期规则。索引只包含 ID、批次、槽位、时间以及 Codex 的仓库摘要和模式。ID 仅供本机核对，Web 不提供 ID 列表。请勿把索引上传到公开仓库。

Codex 在观察到有效的单一会话元数据时写入。DSH 在收槽探测和紧急修复前登记。若会话未创建或缺少可靠的 ID，槽位需要复核。旧批次没有写出的 ID 无法补建。索引本身无法还原已删除的对话、未提交代码或容器。

## Codex 同一会话补发

1. 在原仓库执行 `./codex/pirten --repo "$repo" handoff`，逐槽检查交接正文、补丁证据与调用数，取得 `batch` 和 `receipt`。只浏览 Web 或运行 `panel handoff` 不会写入回执。
2. 确认原批次仍是最新、尚未暂存的普通 Docker 批次，基线未变且工作树干净。同批多个槽位可依次补发，每次结束后先读取并核对本次补发的 handoff，再引用原批次和原回执处理下一槽。中间出现其他普通批次、应用补丁或基线变化时停止。使用原面板账号、镜像、会话和原任务约束。恢复前还会检查封存期限、预算与工具配对。原任务通过环境凭据启动时省略 `--account`，须自行确认凭据仍属于原账号。
3. 仅在确认补发范围及额度后，将回执中的值赋给 `batch` 和 `receipt`，执行下列命令。命令会产生模型请求。

~~~sh
./codex/pirten --repo "$repo" --account --batch "$batch" --receipt "$receipt" emergency task7
~~~

该入口仅限受阻或短会话，一次只补发一个槽位。沿用原容器与同一会话 ID，重新注入当次有效的凭据，累计原有调用。新批次的 `task1` 通过 `parent.slot` 指向原槽。原批次保留原样，新补丁仍须单独审查，不会自动合并其他槽位。每个原封存只允许一次补发，失败不自动切换到新会话。若原容器或 ID 缺失、账号不符或封存已到期，停止补发。

Web、终端菜单和 `panel watch` 启动时及运行期间每分钟检查清理，新的实际 `run` 也会先检查。无常驻进程时可执行 `prune`。超过 6 小时即拒绝恢复，物理回收可能晚于期限。运行中、引擎不可用或身份不匹配时不会强删。保留的容器含源码、工作目录与原始对话，占用磁盘并对有 Docker 权限的用户可见。独立执行 Docker 全局清理、重置引擎或手动删除容器可能使现场提前丢失。

## 本轮验证

- 本次 32 路只读代码审查确认过 32 个实际容器同时运行，所有 32 槽均产生真实模型调用，累计 1,211 次。27 槽待审，5 槽受阻，未将整批判为通过。第 9、10、31 槽同会话各补发一次后仍被上游 HTTP 400 凭据检查拒绝。详见[实际 32 路审查](2026-12-29-review32.md)。

- 真实八路批次请求 `gpt-6.3-astra` 和 Ultra，本机同时运行峰值为 8。各槽记录 28、26、23、22、24、29、3、18 次，合计 173。七份交接正文和补丁分别核对。第七槽缺少正文和补丁，整批禁止直接暂存。打包功能由主会话补齐。
- 该旧批次容器退出时已删除。修复后，离线隔离容器中的真实 CLI 使用同一会话完成两轮模拟响应。调用累计从 1 到 2。时钟模拟到期后容器被回收，ID 和原批次证据仍在。没有用真实账号补发。
- 在 Linux 测试解压后的两个终端入口、两个 Codex Web 页面、DSH 面板加载和 PowerShell 7 启动脚本。Windows 原生 DPAPI、完整 DSH 宿主和真实计费未验证。开发机 Docker 缺少部分 cgroup 限额能力。请在目标机核实资源限制和可用磁盘。

## 从源码构建

普通回归在 `plugin` 目录运行 `npm test`。以下命令在源码根目录运行，单独检查预算副本、包内容、摘要可重复性及各入口。离线容器联测需显式提供已安装可信镜像的完整 ID。

~~~sh
python -B tools/verify.py
python -B tools/sync_budget.py
python -B -m unittest discover -s tools -p 'test_edition*.py'
python -B tools/build_editions.py /path/to/output --release 1.0.0-rc1
python -B codex/tests/retention_smoke.py "$(docker image inspect --format '{{.Id}}' pirten-codex:1)"
~~~
