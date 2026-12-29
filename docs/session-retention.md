# 工作槽会话保留与紧急补发

DSH 和独立 Codex 分别维护最近 128 个不同的工作槽会话 ID。新记录置顶，重复登记刷新位置。索引不按时间删除。第 129 个不同的 ID 会挤出最旧记录。只有单一会话文件、元数据、ID 和工作目录一致才登记。失败槽也保留已核实的 ID。索引损坏或没有可靠的 ID 时，任务不能正常通过回收。

- DSH 在收槽与紧急补发前写入 `~/.dsh/state/pirten/recent-sessions.json`。原生封存和工作区备份沿用 DSH 的回收规则。
- Codex 在工作槽报告有效元数据后写入 `~/.pirten-codex/recent-sessions.json`，同一系统用户跨仓库汇总。索引包含会话 ID、时间、仓库摘要、批次、槽位及模式。不要将索引复制到公开仓库。
- 实际 Codex Docker 工作槽从停止封存起保留 6 小时。补发收尾后重新计时。超过期限不能恢复，物理清理可能稍后完成。容器中包含原始对话、快照和工作文件。请限制 Docker 访问权限，预留磁盘空间。手动删除或全局清理 Docker 可能提前丢失现场。
- local 模式清理临时目录，只保留 ID 和已传回的批次证据。smoke 不产生会话。旧批次没有写出的 ID 无法补建。仅凭 ID 不能恢复已删除的容器或未传回的文件。

## Codex 操作

从源码根目录执行，下列命令读取索引和核对过期容器，不会向模型发请求。普通实际 `run` 之前也会检查过期容器。关闭常驻面板时，可定期执行 `prune`。清理只针对完整 ID、镜像、归属和隔离配置核对通过的已停止容器，保留索引、交接和审计。

~~~sh
python -B codex/plugins/pirten/scripts/pirten.py sessions
python -B codex/plugins/pirten/scripts/pirten.py prune
~~~

发生中断后先检查原仓库的 `status`，确认没有在途调度再执行必要的 `recover`。用 `--repo <原仓库> handoff` 读取最新未暂存批次，分别核对交接正文、补丁和调用记录，取得 `batch` 与 `receipt`。原账号、基线、工作树、镜像、会话、预算和工具配对均须匹配。使用环境凭据时请自行确认仍是原账号。若通过面板账号派发，补发时须继续指定原账号。

下例面向原先使用环境凭据的第七槽。执行会发起真实模型请求，请先确认范围和额度。

~~~sh
python -B codex/plugins/pirten/scripts/pirten.py --repo "$repo" --batch "$batch" --receipt "$receipt" emergency task7
~~~

每个原封存只允许补发一次，范围限受阻或短会话，沿用原槽任务书和会话，调用数累计。补发结果形成新的单槽审阅批次，`task1` 通过 `parent.slot` 关联原槽。原批次证据不变，其他槽的补丁不会自动合并。失败时不会自动切换为新会话。DSH 的使用方法见主 README 的封存会话紧急修复段落。
