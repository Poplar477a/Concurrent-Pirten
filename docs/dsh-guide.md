# DeepSeek Harness 操作指南

[安装插件](editions/Windows-DeepSeekHarness.md)后重启 DSH，选择 **Pirten 隔离开发**。DSH 和独立 Codex 分别保存账号、批次和会话记录。

## 从预检到验收

1. 说明项目来源、目标、可修改的文件和验收命令。主会话负责取源和拆分任务，各工作槽只处理分配给自己的文件。
2. 预检账号、并发和依赖。先切换到要使用的账号，再按已确认的额度设置并发上限。
3. 确认范围和费用后派发。运行 `.\plugin\open-dashboard.ps1`，在[面板](http://127.0.0.1:18732/)查看排队、运行和交接状态。
4. 逐槽检查交接正文、Git 变更和调用量。通过 `pirten_result` 选择 `python-unittest` 或 `node-test` 复测，核对 `projectTests.ok` 和 `revision`。`tests.ran=false` 表示未运行联合测试。

候选复测在断网容器内进行。空套件、失败、跳过、提前停止和超时都会阻止验收。出现 `CONTENT_REVIEW` 时，先检查触发规则的文件，再决定如何处理。

## 暂停与恢复

| 情况 | 处理 |
| --- | --- |
| 暂停新任务 | 面板可手动暂停 24 小时。运行中的槽位继续收尾 |
| 多槽断流 | 同一账号与接口默认在 60 秒内有 3 个独立槽位断流时暂停。确认服务恢复且现有槽位结束后，在面板解除 |
| 只完成一部分 | 用 `pirten_recover` 核对已有提交、未提交改动和外部操作，只接续尚未完成的部分 |
| 需要继续原会话 | 先核对[封存期限和补发条件](session-retention.md)，再检查对应槽位 |

解除手动暂停不会清除断流保护或 429 冷却，也不会自动重发任务。

## 检查原会话

在安装包根目录运行。将批次前缀与槽号换成实际值。

~~~powershell
node plugin/emergency.mjs list --all
node plugin/emergency.mjs inspect 批次前缀 task7
~~~

先核对[错误与重试](retries.md)中的恢复条件，确认任务未完成、容器和会话匹配、冷却已结束且额度允许，再运行下列命令。它会请求模型并占用当前账号的并发名额。

~~~powershell
node plugin/emergency.mjs run 批次前缀 task7
~~~

需要单独管理补救任务时，运行 `node plugin/dashboard.mjs --remedy`，打开 [127.0.0.1:18734](http://127.0.0.1:18734/)。

[开发常见问题](troubleshooting.md) · [工具说明](../plugin/dispatch-rules.md) · [操作技能](../plugin/SKILL.md)
