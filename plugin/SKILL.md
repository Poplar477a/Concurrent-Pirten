---
name: parallel-codex-dispatch
description: 用于 Pirten 隔离开发、并发研究和已有任务接续。
---

# Pirten 隔离工具用法

主会话负责理解需求、选择工具和核验成果。宿主上的代码编辑、测试、工具维护和故障定位都可以正常进行。插件负责隔离区分配、写入冲突检测、限流和 Git 审计。下面是常见用法，按实际需要组合。

## 研究已有项目

例如用户想把两个仓库结合成手机离线知识库，并要求并发研究。pirten_sync 从消息中的公开链接取得快照。pirten_inspect 可查入口和接口。一次调用 pirten_review，把每项背景和目标写入 topics，例如“离线索引的导出契约与体积”和“手机端加载接口、内存和兼容性”，最后由主控核对二者能否对接。pirten_workspace 可查看已有快照。

## 开发与接续

从零开始时，pirten_propose 记录目标和验收条件，用户确认后用 confirm=true 开始。已有项目可以直接用 pirten_develop。每项包含 task、files 和 acceptance。parallel 表示并发数。小改动可在主会话直接完成。estimated_turns 可填预计调用量，少于 18 的开发项会在派发前提示。

例如，32 个独立任务同时分组可用 group={"size":4,"groups":8}，顺序分批可用 batchSize=4。需要先试跑时可选 stage="pilot" 和 target=16，通过后用 stage="approve"，扩容用 stage="expand" 和新 target。

pirten_plan 预检分工。usePlan=true 使用同轮预检结果。同文件的不同目标按依赖顺序分批，独立文件可并行。pirten_status 展示进度。pirten_result 读取交接和证据，按 submitItems 逐项给出 decision 和 reason。已验收、仍有授权的待办可用 nextBatch=true 接续。

开发批次 published=true 后，需要运行项目测试时可在原会话单独调用 pirten_result(verify="python-unittest") 或 pirten_result(verify="node-test")。在断网容器运行已合并快照 tests/ 下的测试。用 projectTests.revision、testedAt、exit、passed、failed、skipped 和 ok 汇报版本、时间和结论。后续 status 和 result 可读取此版本最近一次复测，缺失时只能说明尚无可核验记录。复测不改写交接、审计和调用数。

## 排障与维护

pirten_diagnose 返回错误链和审计信息。可以查宿主日志、修复代码、补测试并验证。接口返回的错误只描述这次调用。pirten_recover 的 inspect 查看可恢复项，merge 仅验证合并，resume 以新会话接续。原线程修复入口在面板的「封存会话紧急修复」。按实际未完成工作决定是否接续。通用项目可接续核实过的失败项和未启动项。tests.ran=false 表示未跑联合测试。

pirten_check 运行插件回归。pirten_recycle 预览可回收范围，用户确认后清理。对用户说明实际成果和仍需取舍的事项，内部定位由主控完成。
