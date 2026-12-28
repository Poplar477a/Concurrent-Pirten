# Pirten 插件单槽实测记录

2026-12-27 本地时间，pirten-devbox 的独立仓库 pirten-telemetry，未合并。任务为开发会话统计模块和离线单元测试。

| 项目 | 结果 |
|---|---|
| 批次 | 3df0034fbe8549ae7ab6475c2e3954edc792dfae669116145a8a413be0754978 |
| 基线 | 443bd73cb6079d9b654e1073b190c2668e945adb |
| 提交 | 68b2073b80d8e2bcd9b005ae877aac1569d62d9e |
| 工作树 | /workspace-wt/p3df0034fbe8549a/budget |
| 退出码与时长 | 0，441.6 秒 |
| 原生 check_calls 与插件 | 均为 22/100 |
| 工具 | 21 次调用，21 次结果 |
| 用户记录 | 1 条任务输入和 1 条指令注入，平台是否计入以官方为准 |
| 单次输入峰值 | 38,723 |
| 累计输入 | 569,178，包含重复历史。平台 250K 的具体计算方式未核实 |
| 改动 | session_metrics.py 和 tests/test_session_metrics.py，越界 0，工作树干净，git diff --check 通过 |
| 验证 | 容器独立复跑 17 项通过，Windows 集成后 Python 17 项和 Node 17 项通过 |
| 官方判分 | 未知 |

启动时遇到 Windows 无扩展名 docker 文件优先被选中的问题。未产生工作树的失败尝试已归档，修复后一个真实会话完成。未执行并发压力测试。测试命令识别为启发式，未识别到本次会话中的测试证据，以上测试结果以独立复跑为依据。

从 F 盘源码目录复核结果。

```powershell
node verify.mjs status 3df0034fbe8549ae7ab6475c2e3954edc792dfae669116145a8a413be0754978
node --test test.mjs
python -B -m unittest discover -s tests
```
