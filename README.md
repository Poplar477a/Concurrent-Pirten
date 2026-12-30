<h1 align="center">
  <img src="docs/assets/pirten.svg" width="100%" alt="Concurrent-Pirten">
</h1>

<p align="center"><strong>并行开发，逐项审阅。</strong> 每个工作槽独立运行，交回补丁、测试结果和调用记录。</p>

<p align="center">
  <a href="https://github.com/Poplar477a/Concurrent-Pirten/releases/tag/0.1.2"><strong>下载 0.1.2 正式版</strong></a>　·　
  <a href="docs/editions.md">安装与升级</a>　·　
  <a href="docs/README.md">使用文档</a>　·　
  <a href="docs/troubleshooting.md">常见问题</a>　·　
  <a href="https://github.com/Poplar477a/Concurrent-Pirten/issues/new/choose">反馈问题</a>
</p>

## 选择安装包

| 平台 | 宿主 | 操作界面 | 安装指南 |
| --- | --- | --- | --- |
| Windows | DeepSeek Harness | 原生插件、网页 | [DSH](docs/editions/Windows-DeepSeekHarness.md) |
| Windows | Codex CLI | 终端、网页 | [CLI-Web](docs/editions/Windows-Codex-CLI-Web.md) |
| Linux | Codex CLI | 终端、网页 | [CLI-Web](docs/editions/Linux-Codex-CLI-Web.md) |
| Linux | Codex CLI | 仅终端 | [CLI-CLI](docs/editions/Linux-Codex-CLI-CLI.md) |

> [!TIP]
> 下载后先[核对 SHA-256](docs/editions.md#核对文件)，再解压到新目录。使用 Codex 时请保留解压目录。[卸载说明](docs/editions.md#卸载)

## 第一次使用

在 [DSH](docs/dsh-guide.md) 中选择 Pirten 预设，或在 [Codex](codex/README.md) 中选用 Pirten 技能。先让主会话做一次不派发的预检。

> 用 Pirten 检查当前仓库。把能并行修改的任务拆开，列出各自负责的文件、依赖和测试命令。先给我计划，等我确认再执行。

1. **看计划**　独立任务可并行，修改同一文件的任务分阶段执行。实际并发受账号、仓库和任务数限制，最多 32 路。
2. **看进度**　通过网页或[终端面板](docs/editions/terminal.md)查看队列、占用和调用量。实际派发会消耗模型额度。
3. **看结果**　逐槽核对交接正文、Git 补丁和测试结果。遇到 400、403 或 429，先查[错误与重试](docs/retries.md)。断线后检查[原会话能否恢复](docs/session-retention.md)。

## 参与开发

[源码与测试](docs/development.md) · [开发常见问题](docs/troubleshooting.md) · [MIT 许可](LICENSE) · [Zod 许可](vendor/LICENSE.zod)

<details>
<summary>分支表</summary>

| 分支 | 用途 |
| --- | --- |
| `main` | 插件、测试和构建工具 |
| `reference/platform` | 宿主与镜像参考 |
| `fixtures/telemetry`、`fixtures/telemetry-base` | 计量测试与基线 |
| `archive/legacy` | 已停用的实现 |

</details>
