# Concurrent-Pirten

[下载 1.0.0-rc2](https://github.com/Poplar477a/Concurrent-Pirten/releases/tag/1.0.0-rc2) · [文档目录](docs/README.md) · [问题反馈](https://github.com/Poplar477a/Concurrent-Pirten/issues/new/choose)

Pirten 为 DeepSeekHarness 和 Codex CLI 提供并发工作槽、任务交接、Git 补丁审计、本机 Web 与终端操作。当前整包版本为 **1.0.0-rc2**，属于候选预发布。DSH 组件为 2.9.7，Codex 组件为 1.3.1。组件号与 RC1 相同，升级需重新运行安装器并重开会话，不能只根据组件号判断是否更新。

## 选择版本

| 版本 | 使用入口 | 界面 |
| --- | --- | --- |
| [Windows DeepSeekHarness](docs/editions/Windows-DeepSeekHarness.md) | PowerShell 7 运行 `.\plugin\install.ps1` | DSH 原生插件和 Web |
| [Windows Codex CLI-Web](docs/editions/Windows-Codex-CLI-Web.md) | `.\codex\install.ps1` | Web 和完整终端面板 |
| [Linux Codex CLI-Web](docs/editions/Linux-Codex-CLI-Web.md) | `./codex/install.sh` | Web 和完整终端面板 |
| [Linux Codex CLI-CLI](docs/editions/Linux-Codex-CLI-CLI.md) | `./codex/install.sh` | 纯终端，不含 Web 组件 |

完整下载、校验与升级步骤见[四版本指南](docs/editions.md)。四个 ZIP 都含独立 README 与许可证，不含账号、模型额度、宿主应用、Docker 镜像或完整测试目录。请完整解压并保留相对路径。下载附带的 SHA-256 清单用于核对附件。

## RC2 更新

- 新建隔离工作槽通过 PostToolUse 钩子提前检查工具结果。命中高置信度敏感格式时，CLI 用安全提示替代结果后继续，减少上游凭据筛查造成的会话中断。
- DSH 和 Codex 共享错误分类，保留上游拒绝原因，明确凭据拒绝时阻止未处理原因的重复补发。
- 保留既有源码、交接和补丁检查，分别报告空补丁、超大补丁与敏感补丁。
- 重整安装、升级、操作、开发和验证文档。详情见 [RC2 发布说明](docs/releases/1.0.0-rc2.md)。

这些钩子只安装在新工作槽各自的 CODEX_HOME，主指挥会话的规则、钩子与历史保持不变。旧封存槽不热替换规则。实现范围和限制见[隔离槽筛查记录](docs/2026-12-29-blocked-slots.md)。

## 主要能力

- 同一账号配置最高 32 并发，实际并发受账号确认额度、仓库配置、计划及当前独立任务数限制。
- Web 版内置终端面板，纯 CLI 版无需浏览器即可查看账号、预算、批次、交接并执行确认后的管理操作。
- DSH 与 Codex 分别保存最近 128 个不同的工作槽会话 ID。新 Docker 实际任务停机后封存 6 小时，回收容器后仍保留 ID 和批次证据。ID 本身无法恢复已删除的容器。
- 交接正文、Git 审计和调用计数独立核对。候选补丁可显式离线验收，未通过时不能借验收结果自动暂存。

## 阅读顺序

| 要做的事 | 文档 |
| --- | --- |
| 下载、安装、从 RC1 升级 | [四版本指南](docs/editions.md) |
| Codex 初始化、派发与补丁验收 | [Codex 操作指南](codex/README.md) |
| 无浏览器管理账号与批次 | [终端命令](docs/editions/terminal.md) |
| DSH 调度、暂停和恢复 | [DSH 运行指南](docs/dsh-guide.md) |
| 6 小时封存与 128 条 ID | [会话保留](docs/session-retention.md) |
| 已测范围与运行限制 | [RC2 验证记录](docs/releases/1.0.0-rc2-validation.md) |
| 修改源码、运行回归与构建 | [开发指南](docs/development.md) |
| 历史改进、审查与事故证据 | [文档目录](docs/README.md#改进与历史证据) |

## 安全与运行限制

敏感筛查属于格式规则，存在误报与漏报，未覆盖所有模型出站内容。CLI 的隔离区本地台账可能仍保留被阻止传递的工具结果。不能保证上游不会继续拒绝请求。

Docker 工作槽运行需要可信本地引擎、固定镜像和可用网络。本机 local 模式没有容器级隔离。有 Docker 权限的用户能够读取封存容器。Linux 凭据依赖内核密钥环，Windows 凭据依赖当前用户 DPAPI，两端账号与状态分别维护。

当前验证环境为 Linux ARM64。Windows PowerShell 路径可做跨平台检查，Windows 原生 DSH、DPAPI 与 Docker Desktop 仍需目标机验证。开发机 Docker bridge 存在 DNS 超时，部分 cgroup 限额不可用。本候选版本不构成完整安全审计通过或所有目标系统生产验收通过的声明。

## 分支表

| 分支 | 用途 |
| --- | --- |
| `main` | 现行 DSH 与 Codex 插件、测试、离线依赖和核验工具 |
| `reference/platform` | Windows 宿主和镜像构建参考，只按需要对照 |
| `fixtures/telemetry`、`fixtures/telemetry-base` | 遥测实验与原始基线 |
| `archive/legacy` | 旧 MCP、预设与历史实验，仅作证据 |

现行源码位于 `plugin/`，Codex 发布副本位于 `codex/plugins/pirten/`。不要合并参考分支来补运行依赖。普通回归从 plugin 目录运行 `npm test`，smoke、安装器和真实派发均单独执行。

原创代码与文档采用 [MIT](LICENSE)。随附 Zod 保留[原作者许可](vendor/LICENSE.zod)。
