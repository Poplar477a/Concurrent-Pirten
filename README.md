# DSH Pirten 原生插件 · 2.6.14

这里是现行插件的维护分支 `main`。r3 表示源码整理批次，插件版本和运行行为沿用 2.6.14。入口是 [plugin/native.mjs](plugin/native.mjs)。工作区根目录的同名旧项目和历史压缩包不属于本仓库的安装输入。

## 按任务定位

| 需要确认的行为 | 先读这些文件 |
| --- | --- |
| DSH 主智能体、原生工具与子智能体限制 | [native.mjs](plugin/native.mjs)、[preset.yml](plugin/preset.yml)、[dispatch-rules.md](plugin/dispatch-rules.md) |
| 会话绑定、并发、任务长度预检和工作区写入冲突 | [bindings.mjs](plugin/bindings.mjs)、[mediation.mjs](plugin/mediation.mjs)、[coordinator.mjs](plugin/coordinator.mjs) |
| 最新基线、交接判断和中断恢复 | [baseline.mjs](plugin/baseline.mjs)、[continuity.mjs](plugin/continuity.mjs)、[handoff.mjs](plugin/handoff.mjs)、[recovery.mjs](plugin/recovery.mjs)、[draft.mjs](plugin/draft.mjs) |
| Codex 隔离执行 | [core.mjs](plugin/core.mjs)、[isolation.mjs](plugin/isolation.mjs)、[prepare.py](plugin/prepare.py)、[isolated-run.ps1](plugin/isolated-run.ps1)、[slot.sh](plugin/slot.sh) |
| 调用计数、预算和审计 | [check_calls.py](runtime/check_calls.py)、[budget.py](plugin/budget.py)、[second-pass.py](plugin/second-pass.py)、[probe.py](plugin/probe.py)、[session_metrics.py](plugin/session_metrics.py) |
| Web 面板、账号和并发限制 | [dashboard.mjs](plugin/dashboard.mjs)、[dashboard.html](plugin/dashboard.html)、[view.js](plugin/view.js)、[accounts.mjs](plugin/accounts.mjs)、[limits.mjs](plugin/limits.mjs) |

### 哪些规则生效

- DSH 的主规则来自 `plugin/dispatch-rules.md`。安装器将其填入 `plugin/preset.yml` 并与 `plugin/cordis.patch.yml` 合成注册配置。`plugin/SKILL.md` 用于同步已有的对应技能。
- Codex 每个槽位的规则由 `plugin/worker-AGENTS.md`、`plugin/worker-SKILL.md` 渲染。槽位使用自己的交接文件。DSH 阅读正文后作出判断，执行长度单独用于调度。
- `runtime/check_calls.py` 是镜像内计数器的源码副本。运行时由 vault 将脚本复制到工作容器。单独修改这里的副本不会自动更新容器。
- `plugin/` 保留原相对路径，供安装器、动态导入和跨语言脚本使用。`verify-*` 等独立复验脚本有各自前置条件。真实派发入口和本地测试应当分开使用。

## 从干净副本开始

建议 Windows 使用浅目录，例如 `F:\psrc`。需要 Python 3、Git、PowerShell 7 和支持当前测试 API 的 Node.js。完整回归需要可用的本地 Docker 引擎与预置镜像。测试环境使用 Node.js 26、Python 3.13 及 Codex CLI 0.180.0。

```powershell
python -B tools/verify.py --prepare
Set-Location plugin
npm test
```

第一步校验发布快照并离线还原随附的 zod 3.25.76，不覆盖内容不一致的本地文件。`npm test` 由 package.json 明确列出测试，不请求模型。`smoke.mjs` 等单独脚本可能发起真实请求，请勿批量执行所有脚本。

部署时在上述 plugin 目录运行 `./install.ps1`，会备份并更新当前用户的 DSH 配置。需要已有 DSH 桌面环境、隔离仓库和镜像。安装器不初始化账号或镜像，镜像摘要见 `plugin/isolation.mjs`。项目不包含用户凭据、业务工作树、DSH 与 Codex CLI 本体、Docker 镜像。

## 分支边界

| 分支 | 用途 |
| --- | --- |
| `main` | 现行 DSH 与 Codex 插件、计数器、测试、离线依赖和核验工具 |
| `reference/platform` | Windows 宿主和镜像构建源码、两版初始化脚本、技能与注册快照。包含旧的部署选项，不代表当前工作容器网络策略 |
| `fixtures/telemetry` | 遥测实验的完整 Git 树，含 budget 分支的原版单测。其 `probe.py` 与插件同名，职责不同 |
| `fixtures/telemetry-base` | 上述遥测实验的原始基线 |
| `archive/legacy` | 旧 MCP 实现、旧预设与原有历史实验文档。仅作回溯 |

各分支为分离的快照，只有两个遥测版本保留了父子关系。不要把参考分支合并进 main 来补依赖。若从 bundle 克隆，使用 `git branch -a` 查看全部分支，使用 `git show origin/reference/platform:README.md` 读取参考说明即可。仓库初始导入用中性提交身份，源目录没有可继承的插件提交历史。

## 对照和校验

[旧包路径索引](audit/r2-paths.tsv) 逐项保存 r2 的 769 个有效载荷文件。感叹号后为依赖压缩包内路径。[遥测对照](audit/telemetry.tsv) 标出补齐的分支文件和 Git 模式。使用完整 Git 副本执行 `python -B tools/verify.py --all` 核对所有映射、两个遥测树及其可执行位。已编辑的副本可能因摘要不同而校验失败，建议在开发前核验。
