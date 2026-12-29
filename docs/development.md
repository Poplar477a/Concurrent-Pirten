# 开发、测试与源码边界

当前维护分支为 main。现行插件维护 plugin 下的源码，并同步生成 Codex 副本。工作槽模板只约束隔离执行，不作为维护宿主仓库的指令。发行 ZIP 不含完整测试目录，开发与下列测试均从 Git 副本运行。

## 按任务定位

| 需要确认的行为 | 先读这些文件 |
| --- | --- |
| DSH 主智能体、原生工具与子智能体限制 | [native.mjs](../plugin/native.mjs)、[preset.yml](../plugin/preset.yml)、[dispatch-rules.md](../plugin/dispatch-rules.md) |
| 会话绑定、并发、任务长度预检和工作区写入冲突 | [bindings.mjs](../plugin/bindings.mjs)、[mediation.mjs](../plugin/mediation.mjs)、[coordinator.mjs](../plugin/coordinator.mjs) |
| 最新基线、交接判断和中断恢复 | [baseline.mjs](../plugin/baseline.mjs)、[continuity.mjs](../plugin/continuity.mjs)、[handoff.mjs](../plugin/handoff.mjs)、[recovery.mjs](../plugin/recovery.mjs)、[draft.mjs](../plugin/draft.mjs) |
| Codex 隔离执行 | [core.mjs](../plugin/core.mjs)、[isolation.mjs](../plugin/isolation.mjs)、[prepare.py](../plugin/prepare.py)、[isolated-run.ps1](../plugin/isolated-run.ps1)、[slot.sh](../plugin/slot.sh) |
| 调用计数、预算和审计 | [check_calls.py](../runtime/check_calls.py)、[budget.py](../plugin/budget.py)、[second-pass.py](../plugin/second-pass.py)、[probe.py](../plugin/probe.py)、[session_metrics.py](../plugin/session_metrics.py) |
| Web 面板、账号和并发限制 | [dashboard.mjs](../plugin/dashboard.mjs)、[dashboard.html](../plugin/dashboard.html)、[view.js](../plugin/view.js)、[codex-web.mjs](../plugin/codex-web.mjs)、[codex-control.mjs](../plugin/codex-control.mjs)、[accounts.mjs](../plugin/accounts.mjs)、[limits.mjs](../plugin/limits.mjs) |

### 哪些规则生效

- DSH 的工具简介来自 `plugin/dispatch-rules.md`。安装器将其填入 `plugin/preset.yml` 并与 `plugin/cordis.patch.yml` 合成注册配置。`plugin/SKILL.md` 用于同步已有的对应技能。
- Codex 每个槽位的规则由 `plugin/worker-AGENTS.md`、`plugin/worker-SKILL.md` 渲染。槽位使用自己的交接文件。DSH 阅读正文后作出判断，执行长度单独用于调度。
- `runtime/check_calls.py` 是镜像内计数器的源码副本。运行时由 vault 将脚本复制到工作容器。单独修改这里的副本不会自动更新已有容器。
- `plugin/` 保留原相对路径，供安装器、动态导入和跨语言脚本使用。`verify-*` 等独立复验脚本有各自前置条件。真实派发入口和本地测试应当分开使用。

## 从干净副本开始

建议 Windows 使用浅目录，例如 `F:\psrc`。需要 Python 3、Git、PowerShell 7 和支持当前测试 API 的 Node.js。完整回归需要可用的本地 Docker 引擎与预置镜像。RC2 发布验证使用 Node.js 24.22.3、Python 3.14.8、PowerShell 7.4.6 和 Codex CLI 0.180.0。

```powershell
python -B tools/verify.py --prepare
Set-Location plugin
npm run check
```

第一步校验发布快照并离线还原随附的 zod 3.25.76，不覆盖内容不一致的本地文件；修改受管文件后用 `python -B tools/verify.py --write` 重算 `audit/main.tsv` 摘要再校验。`npm run check` 先对入口做 `node --check` 语法门禁再运行 `npm test`；`npm test` 由 package.json 明确列出测试，不请求模型。`smoke.mjs` 等单独脚本可能发起真实请求，请勿批量执行所有脚本。

Linux 上可用 [Codex 开发镜像](../codex/README.md#linux-开发与离线验证) 运行离线容器测试。在 `plugin` 目录执行 `PIRTEN_TEST_IMAGE_ID="$(docker image inspect --format '{{.Id}}' pirten-codex:1)" npm test`。仅这些测试使用指定的本地镜像 ID，禁止拉取镜像，保持断网。生产工作槽和验收容器继续使用原有固定镜像。资源限制还取决于 Docker 引擎和宿主内核的 cgroup 支持。

### 运行环境与已知边界

- 需要 Node.js **>= 22.5**（`transport.mjs` 使用内置 `node:sqlite`；Node 22.x 会打印一次 `ExperimentalWarning`，不是故障）。`package.json` 的 `engines` 与 `install.ps1` 的版本检查会拦截更低版本；`native.mjs` 使用当前 Node 的 `process.execPath` 启动 coordinator/dashboard，不再依赖固定安装盘符。
- `native.mjs` 启动的 dashboard 会把启动错误或非零退出写入插件目录 `dashboard.log`（含最近 1500 字 stderr），便于排查面板不可用。
- 断流保护记录在 `~/.dsh/state/pirten/transport.sqlite`（写入路径启用 WAL，读取路径只读且不建表）；闩锁需人工核对服务与账号后在面板解除，不会自动重投旧请求。策略文件损坏时面板显示 `TRANSPORT_POLICY_INVALID` 并保持 fail-closed。
- 封存会话紧急修复与普通槽位共享账户并发上限；它不会修改 `task*.final` 等封存记录，结果记录在 `state/pirten/emergency/`。原会话过短时自动补救仍禁止转为新会话。
- 归档/合并前会在容器内扫描提交差异与未提交改动的高置信度敏感内容（私钥、平台 token、JWT、凭据赋值、Authorization 字面量、签名 URL）；只把规则码与 `patchSha256` 写入指标，不回显命中文本。命中时槽位 `gitAudit=review`、`flags` 含 `secret_found`、`error.code=CONTENT_REVIEW`，不会被自动归档或合并，保留容器待人工复核。
- 错误与状态输出统一经 `safety.mjs` 的 `redact()` 脱敏：匹配前会做 NFKC、去除零宽字符并最多还原 4 层 JSON 字符串转义，同时保留原文偏移以准确替换；覆盖私钥块、平台 token、JWT、Authorization/Cookie、签名 URL、凭据赋值、邮箱/电话/身份证/IP，且不改变未命中文本。可选 `~/.dsh/state/pirten/redaction.json` 增加自定义 `terms`（≤64，最长 128 字）与 `patterns`（≤32，最长 256 字，忽略大小写）；坏 JSON、非法正则或超限条目会被忽略并计数，不阻塞调用。输出始终截断到 1600 字符。
- `public_source.py` 和 `project-check.py` 的 DSH 与 Codex 副本由 `python -B tools/sync_budget.py` 一致性检查（`--write` 可从 DSH 副本同步）。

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

[旧包路径索引](../audit/r2-paths.tsv) 逐项保存 r2 的 769 个有效载荷文件。感叹号后为依赖压缩包内路径。[遥测对照](../audit/telemetry.tsv) 标出补齐的分支文件和 Git 模式。使用完整 Git 副本执行 `python -B tools/verify.py --all` 核对所有映射、两个遥测树及其可执行位。已编辑的副本会因摘要不同而校验失败：开发期间用 `--write` 更新摘要，提交前再跑一次无参数校验与 `tools/sync_budget.py`。
