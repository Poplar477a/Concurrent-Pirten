# DSH 与 Codex 双端源码归档 2.6.14-r2

r2 表示重新核对并补充源码，插件版本仍为 2.6.14。默认使用完整包。分包用户请将 DSH 和 Codex 两份解压到同一父目录。分包的文件路径互不覆盖，合并后与完整包的源码、依赖和配套材料一致。

## 校验和阅读

1. 在解压根目录执行 `python -B VERIFY.py --strict`。仅解压分包时使用 `python -B VERIFY-DSH.py --strict` 或 `python -B VERIFY-Codex.py --strict`。建议在运行其他测试前校验，运行后新产生的缓存会被严格模式报告。校验只读取本地文件，不会安装或发起模型请求。
2. FILES.tsv 按文件标出端、来源、大小、SHA256 及占位符替换情况。support/registered/installed-coverage.tsv 将安装目录和 DSH 模块的文件映射到归档路径。support/runtime-coverage.tsv 给出两个容器的全部运行时文件、原始摘要和归档摘要。
3. 现行插件从根目录 native.mjs、preset.yml、dispatch-rules.md、install.ps1 和 package.json 开始。进入 coordinator.mjs 查看派发、回收与验收。连续批次、中断恢复及草稿处理分别在 continuity.mjs、recovery.mjs 和 draft.mjs。dashboard.mjs、dashboard.html、view.js 为本机面板。
4. 现行执行链由 core.mjs、worker.mjs、isolation.mjs 和 isolated-run.ps1 驱动。prepare.py 根据 worker-AGENTS.md 与 worker-SKILL.md 生成每个工作槽的规则，slot.sh 进入 Codex CLI。budget.py、second-pass.py、probe.py 和 session_metrics.py 负责预算、追加复核及审计。当前计数器位于 runtime/opt/pirten-runtime/check_calls.py。

## 目录与用途

| 目录 | 用途 |
| --- | --- |
| 根目录及 node_modules/zod | 原生插件、Windows 调度器、隔离执行器、自动化测试、文档及 zod 3.25.76 与许可证。保留相对路径。 |
| runtime/opt/pirten-runtime | pirten-vault-v2 的 5 个运行时文件，其中的初始化模板与现行槽位模板分开保存。 |
| pirten-box-runtime | Windows 宿主对应的完整运行时源码，含 Dockerfile、两种启动脚本、派发和监工脚本、两个代理及其单元测试、规则和技能。此处的入口脚本与旧 devbox 一致，和 vault 版本有差异。 |
| support/registered | 当前插件生成的注册 YAML、软件包注册片段和文件清单。片段只包含本插件的字段，不可用来整体覆盖 DSH 用户配置。 |
| support/parallel-codex-dispatch | 已安装技能文件、手册、Agent 元数据以及两份示例清单。手册描述了早期派发流程。 |
| support/workspace-template、support/telemetry-fixture | 工作区交接模板和遥测示例项目，不含 Git 元数据。 |
| archive/devbox | 从 dispatch-exec.ps1 的内嵌脚本提取 exec_slot_runner.sh，逐字节核对过旧容器内的文件。其他共用文件参见运行时映射。 |
| archive/dsh-pirten-v1、archive/installed-v2 | 历史 MCP 方案、旧安装遗留入口和旧技能，仅供回溯。现行安装器不会加载这些文件。 |

## 运行条件与边界

现行版本需要 Windows、PowerShell 7、Node.js、DSH 桌面配置、Docker、已准备好的隔离仓库及可用镜像。实测 Codex CLI 版本为 0.180.0。镜像与 Rust 工具链摘要在 isolation.mjs 里。老 Dockerfile 在构建时从外部获取 CLI，不能保证重建出当前固定的镜像摘要。仅安装插件不会初始化镜像、凭据或业务项目。保留的旧启动器和代理供研究原始构建流程使用，不会接入现行工作槽。

在具备对应环境且已校验的完整包根目录执行 `npm test`。进入 pirten-box-runtime 后可执行 `python -B -m unittest test_host_key_proxy test_host_download_proxy`。仅查看源码时无需安装。需要部署时请先核对 README.md 和本机环境，根目录的 `./install.ps1` 会更新 DSH 用户配置。

## 范围和隐私

已按目录递归取源。排除本机凭据、 .secrets、用户档案、旧配置备份、.git、缓存、日志、截图、业务工作树和任务记录。开发目录里的 continuation-audit.json 及四份 white-egret-*.json 是运行结果，未作为源码纳入。未打包 DSH、Codex CLI 等外部产品本体和 Docker 镜像。保留全部测试逻辑。对两个入口脚本中的虚拟令牌、代理测试中的模拟凭据、两份历史说明中的本机用户名路径与示例做占位替换，详见 FILES.tsv。宿主原始代码与容器运行时的摘要核对发生在占位处理之前。
