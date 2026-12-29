# 会话恢复

**先确认原容器还在。** 会话 ID 用于查找记录，无法还原已删除的容器、原始对话或未传回的文件。

| 对象 | 保留规则 |
| --- | --- |
| Docker 工作槽 | 停止封存后 6 小时。原会话补发结束后重新计时 |
| 会话索引 | DSH 和 Codex 各保留最近 128 个不同 ID，重复登记置顶。容器到期不清空索引 |
| Codex 本机模式 | 收尾时清理临时目录，保留已登记的 ID 和已传回的批次证据 |
| Linux 面板凭据 | 密钥环最长保留 6 小时，重启可能提前失效。与容器期限分开计算 |

封存容器内有源码和对话。限制 Docker 访问权限，预留磁盘空间，避免全局清理。索引文件位于 `~/.dsh/state/pirten/recent-sessions.json` 和 `~/.pirten-codex/recent-sessions.json`，请勿公开。

## 选择恢复方式

- **DSH**　参照 [DSH 原会话检查](dsh-guide.md#检查原会话)。`SESSION_EXPIRED` 表示已过期，`RETENTION_EVIDENCE` 表示无法核验封存时间。
- **Codex 调度器中断**　先查 `status`。确认没有在途进程后才能执行 `recover`。该命令标记中断状态，不会重启模型或合并代码。
- **Codex 工作槽受阻或会话过短**　可在期限内对合格的原槽补发一次。若上游明确拒绝了凭据内容，先查明原因，避免重复发送。

## Codex 原会话补发

在解压根目录执行。以下用 Linux 举例，Windows 将 `./codex/pirten` 换成 `.\codex\pirten.ps1`。

~~~sh
repo=/path/to/your/repo
./codex/pirten sessions
./codex/pirten --repo "$repo" status
./codex/pirten --repo "$repo" handoff
~~~

核对最新未暂存的 Docker 批次，检查原账号、镜像、Git 基线、交接、补丁与调用记录。工作树必须干净。将回执中的 `batch` 和 `receipt` 分别赋给同名变量。

**下列命令会消耗模型额度。** 示例按原面板账号补发第七槽。原任务使用环境凭据时省略 `--account`，并确认凭据仍属于原账号。

~~~sh
./codex/pirten --repo "$repo" --account --batch "$batch" --receipt "$receipt" emergency task7
~~~

补发沿用原任务和会话并累计调用量。新批次 `task1` 的 `parent.slot` 指向原槽。重新读取新批次的 `handoff`，逐份审阅补丁。其他槽的改动不会自动合并。

## 到期清理

网页、交互菜单和 `panel watch` 在启动时及运行期间每分钟检查封存。没有常驻面板时可执行 `./codex/pirten prune`。该命令会释放到期且归属核验通过的已停止容器，保留会话索引、交接和审计记录。
