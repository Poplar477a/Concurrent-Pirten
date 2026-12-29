# 下载与升级

从 [1.0.0-rc2 发布页](https://github.com/Poplar477a/Concurrent-Pirten/releases/tag/1.0.0-rc2) 下载一个 ZIP 和同页的 `Pirten-SHA256SUMS.txt`。包内包含安装脚本和使用说明。宿主应用、账号和 Docker 镜像需自行准备。

| 平台与界面 | ZIP 文件 | 安装步骤 |
| --- | --- | --- |
| Windows · DSH 原生插件 | `Pirten-Windows-DeepSeekHarness-1.0.0-rc2.zip` | [PowerShell](editions/Windows-DeepSeekHarness.md) |
| Windows · Codex 终端与网页 | `Pirten-Windows-Codex-CLI-Web-1.0.0-rc2.zip` | [PowerShell](editions/Windows-Codex-CLI-Web.md) |
| Linux · Codex 终端与网页 | `Pirten-Linux-Codex-CLI-Web-1.0.0-rc2.zip` | [Shell](editions/Linux-Codex-CLI-Web.md) |
| Linux · Codex 纯终端 | `Pirten-Linux-Codex-CLI-CLI-1.0.0-rc2.zip` | [Shell](editions/Linux-Codex-CLI-CLI.md) |

## 核对文件

在下载目录运行对应命令。将文件名换成所选 ZIP，核对输出与清单中同名文件的 SHA-256。摘要不一致时停止安装。

**PowerShell 7**

~~~powershell
Get-FileHash .\Pirten-Windows-Codex-CLI-Web-1.0.0-rc2.zip -Algorithm SHA256
~~~

**Linux**

~~~sh
sha256sum Pirten-Linux-Codex-CLI-Web-1.0.0-rc2.zip
~~~

## 安装或升级

1. 升级前等当前批次结束，关闭对应面板。保留旧目录和封存容器。
2. 将 ZIP 完整解压到新目录，按上表对应的指南运行安装器。Codex 本地市场会引用该路径，安装后请保留解压目录。
3. 重开宿主会话，核对当前账号、并发上限和项目配置。Windows 首次安装请先看[常见问题](troubleshooting.md#windows)。

更新包沿用 DSH 2.9.7 和 Codex 1.3.1。请以发布页的校验清单和源码提交为准，原 RC2 标签保持不变。新规则只对新建工作槽生效，已有容器按[原封存期限](session-retention.md)保留。
