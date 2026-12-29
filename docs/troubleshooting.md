# 开发常见问题

[Windows](#windows) · [安装与构建](#安装与构建) · [账号与并发](#账号与并发) · [验收与恢复](#验收与恢复)

## Windows

### DSH 安装成功，重启后却没有 Pirten 预设

检查 `~/.dsh/profiles/desktop/cordis.patch.yml`。全新配置可能只有一个顶层空数组 `[]`。如果安装器在它后面又追加 `- insert:`，宿主会报 `YAMLParseError`。

先关闭 DSH，备份配置并使用更新包重装。若仍报错，确认顶层空数组与新增列表同时存在时，只去掉单独占行的顶层 `[]`，保留注释和其他配置。修安装器时要覆盖空配置、已有配置、重复安装和卸载四种情况。

### Docker 验收报 `TREE_CHANGED`

先核对基线、补丁和文件模式。若相同提交只在 Windows 失败，检查 `git config --show-origin --get core.autocrlf`。值为 `true` 时，`git archive` 可能把 LF 转成 CRLF，导致导出内容与 Git 对象摘要不同。

对比导出文件与 `git show <提交>:<路径>` 的原始字节。可在单次导出中用 `git -c core.autocrlf=false archive` 验证原因。还要检查 `.gitattributes` 的导出规则。保留摘要校验，避免修改全局 Git 设置。

### 单测独跑通过，整套失败

| 症状 | 排查方法 |
| --- | --- |
| Node 退出码 134，验收返回 `RUNNER_ERROR` | 查看子进程环境白名单是否保留 Windows 的 `SystemRoot`。只补必要字段 |
| Git 提示 `missing config value` | 检查前序测试是否清空并恢复了整个进程环境。使用独立映射模拟环境，保留空值配置 |
| 文件链接报 `EPERM` 或 Git 临时路径过长 | 换到短临时目录，单独确认文件链接权限和 Docker Desktop 管道访问权限 |
| 验包报 `WinError 193` | 先看失败项所属平台。Windows 无法原生执行 Linux 的 `install.sh` 和 `pirten`，应分别用 `--windows-only` 和 `--linux-only` 在对应系统验包 |
| 回环测试结束却没有拦截提示 | 检查测试使用的 `printf` 和 `python3` 在当前终端是否可用。确认正常输出已传递、合成结果被拦截、会话继续三项都成立 |

## 安装与构建

- **更新后仍加载旧插件**　检查 Codex 本地市场指向的目录。完整解压，重跑安装器并重开会话。相同组件号可能对应不同安装包。
- **面板打开错误或端口被占用**　DSH 与 Codex 共用 `127.0.0.1:18732`。先确认现有服务归属，再启动需要的面板。DSH 启动错误见插件目录下的 `dashboard.log`。
- **源码校验失败**　共享脚本改在 `plugin/`，按[开发指南](development.md#修改与回归)同步副本。先检查差异和缺失文件，再更新摘要。
- **本机可联网，容器仍超时**　普通 `doctor` 不测网络。在已初始化的仓库执行 `--repo <路径> --network doctor`，按 DNS、TCP、TLS 的顺序排查。容器限额以 `cgroupLimits` 各字段为准。

## 账号与并发

- **选了账号却不能调上限**　先切换为生效账号，再调整。遇到 `WEB_ACCOUNT_CHANGED` 或 `WEB_ACCOUNT_BUSY`，刷新并检查其他窗口的操作。临时密钥环失效后要重新导入并切换。导入只新增账号，未切换时仍会使用旧账号。源码开发版可选择永久导入，或将有效临时账号永久保存，见[账号保留与删除](accounts.md)。
- **账号有 8 路，只启动 2 路**　检查 `plan` 的 `repoLimit`、`accountLimit`、`requestedParallel` 和 `waves`。仓库默认上限是 2。修改同一文件的任务会分阶段运行。
- **明确收到 `UPSTREAM_CREDENTIAL_REJECTED`**　检查任务、工具输出和补丁里的敏感内容，保留脱敏错误证据。源码开发版采用有上限的同会话重试，详见[错误与重试](retries.md)。新槽的 `PostToolUse` 只能识别部分格式，本地会话记录仍可能含原文。反馈问题时只贴脱敏后的错误类别和必要行号。

## 验收与恢复

| 症状 | 处理 |
| --- | --- |
| 看过面板仍报 `READ_HANDOFF` | 在原仓库执行 `handoff`，使用同一批次的 `batch` 和 `receipt`。网页和 `panel handoff` 不生成回执 |
| 测试显示通过却不能暂存 | 看 `projectTests.ok`、失败和跳过计数。Python 还要对照 `testFiles` 检查嵌套目录。空套件、提前停止和超时都不能放行 |
| `BASE_CHANGED` 或 `DIRTY_REPO` | 保留现有改动，核对原基线、当前提交和未暂存文件。不要强制重放旧补丁 |
| 任务停在 `short` 或 `blocked` | 核实交接、调用量和原容器。只有符合条件的槽位才能[沿用原会话](session-retention.md)。新会话不会增加旧会话的调用数 |
| 解除手动暂停后仍不能派发 | 分别检查限流、断流和运行锁。服务恢复后，Codex 可按原因执行 `resume-quota confirmed` 或 `resume-transport confirmed`，DSH 使用面板解除。两者都不会自动重发 |

工作槽按调用次数和单次输入峰值中先达到的阈值切换阶段。52 次或 140K 时限制扩读，60 次或 160K 时收尾，68 次或 180K 时交接，75 次或 210K 时限制 Git 操作，86 次或 225K 时保护停止。计量取自 CLI 本地记录。
