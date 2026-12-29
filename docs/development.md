# 开发指南

从 `main` 的完整 Git 副本运行以下命令。发行 ZIP 只包含运行文件。建议使用 Python 3.11 以上、Node.js 22.5 以上和 Git。Windows 还需要 PowerShell 7。完整插件回归依赖本机 Docker 和预置镜像。

## 源码入口

| 修改内容 | 入口 |
| --- | --- |
| DSH 工具注册、预设、安装 | [native.mjs](../plugin/native.mjs) · [preset.yml](../plugin/preset.yml) · [install.ps1](../plugin/install.ps1) |
| 调度、隔离与恢复 | [coordinator.mjs](../plugin/coordinator.mjs) · [isolation.mjs](../plugin/isolation.mjs) · [emergency.mjs](../plugin/emergency.mjs) |
| Codex 调度与执行 | [pirten.py](../codex/plugins/pirten/scripts/pirten.py) · [worker.py](../codex/plugins/pirten/scripts/worker.py) |
| 预算、会话与验收 | [budget.py](../plugin/budget.py) · [session-policy.json](../plugin/session-policy.json) · [project-check.py](../plugin/project-check.py) |
| 网页与终端 | [dashboard.mjs](../plugin/dashboard.mjs) · [codex-web.mjs](../plugin/codex-web.mjs) · [terminal.mjs](../plugin/terminal.mjs) |
| 发行包 | [build_editions.py](../tools/build_editions.py) · [verify_release.py](../tools/verify_release.py) |

## 首次准备

~~~sh
python -B tools/verify.py --prepare
~~~

这一步校验源码摘要并从 `vendor/` 离线还原 Zod。保留模块、安装脚本和模板的相对路径。`worker-AGENTS.md` 与 `worker-SKILL.md` 供工作槽使用。

## 修改与回归

1. 共享脚本以 `plugin/` 为准。修改后用 `python -B tools/sync_budget.py --write` 生成副本。
2. 核对 `git diff`。增删受管文件时同步调整 `audit/main.tsv` 的路径，再用 `python -B tools/verify.py --write` 更新摘要。
3. 在源码根目录执行以下检查。最后两行切换到 `plugin/` 后运行语法检查与默认回归。

~~~sh
python -B tools/verify.py --all
python -B tools/sync_budget.py
python -B -m unittest discover -s codex/tests -p 'test_*.py'
python -B plugin/budget_test.py
python -B -m unittest discover -s tools -p 'test_edition*.py'
cd plugin
npm run check
~~~

`--all` 还会核对[文件映射](../audit/r2-paths.tsv)和[计量基线](../audit/telemetry.tsv)，需要完整分支。只检查当前快照时省略该参数。不要把安装、独立 smoke 或真实派发加入默认回归。

## 构建与验包

回到源码根目录。下面的路径用于本地构建，不会上传附件。

~~~sh
python -B tools/build_editions.py ./dist --release 1.0.0-rc2
python -B tools/verify_release.py ./dist --release 1.0.0-rc2 --report ./dist/validation.json
~~~

验包工具在临时目录测试安装与入口。追加 `--image` 和本机可信镜像的完整 ID 可启用 Docker 离线测试。分平台运行时，Windows 加上 `--windows-only`，Linux 加上 `--linux-only`。

四个 ZIP 的 README 分别来自 [docs/editions](editions/)。三个 Codex 包还会追加 [terminal.md](editions/terminal.md)。修改指南后检查实际解压内容，避免引用包外文件。

## 独立验证

在源码根目录按需选择。安装版检查要求 Codex 插件缓存与当前源码一致。

| 目的 | 命令 |
| --- | --- |
| 本机双槽离线交接 | `python -B codex/tests/smoke.py local --installed` |
| Docker 候选测试 | `python -B codex/tests/smoke.py docker --installed --image <镜像完整ID>` |
| 失败拦截与暂存树一致性 | `python -B codex/tests/acceptance_smoke.py --image <镜像完整ID>` |
| 同会话续跑与到期释放 | `python -B codex/tests/retention_smoke.py <镜像完整ID>` |
| 工具结果筛查 | `python -B codex/tests/content_safety_smoke.py --parallel 1` |

[开发常见问题](troubleshooting.md) · [分支表](../README.md) · [文档目录](README.md)
