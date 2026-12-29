# 下载与升级

从 [0.1.1 正式版发布页](https://github.com/Poplar477a/Concurrent-Pirten/releases/tag/0.1.1) 下载一个 ZIP 和同页的 `Pirten-SHA256SUMS.txt`。包内包含安装脚本和使用说明。宿主应用、账号和 Docker 镜像需自行准备。

| 平台与界面 | ZIP 文件 | 安装步骤 |
| --- | --- | --- |
| Windows · DSH 原生插件 | `Pirten-Windows-DeepSeekHarness-0.1.1.zip` | [PowerShell](editions/Windows-DeepSeekHarness.md) |
| Windows · Codex 终端与网页 | `Pirten-Windows-Codex-CLI-Web-0.1.1.zip` | [PowerShell](editions/Windows-Codex-CLI-Web.md) |
| Linux · Codex 终端与网页 | `Pirten-Linux-Codex-CLI-Web-0.1.1.zip` | [Shell](editions/Linux-Codex-CLI-Web.md) |
| Linux · Codex 纯终端 | `Pirten-Linux-Codex-CLI-CLI-0.1.1.zip` | [Shell](editions/Linux-Codex-CLI-CLI.md) |

## 核对文件

在下载目录运行对应命令。将文件名换成所选 ZIP，核对输出与清单中同名文件的 SHA-256。摘要不一致时停止安装。

**PowerShell 7**

~~~powershell
Get-FileHash .\Pirten-Windows-Codex-CLI-Web-0.1.1.zip -Algorithm SHA256
~~~

**Linux**

~~~sh
sha256sum Pirten-Linux-Codex-CLI-Web-0.1.1.zip
~~~

## 安装或升级

1. 升级前等当前批次结束，关闭对应面板。保留旧目录和封存容器。
2. 将 ZIP 完整解压到新目录。DSH 关闭宿主后直接安装。Codex 换目录升级时，先在**新目录**执行下方[卸载命令](#卸载)解除旧市场注册，再按上表安装。首次安装跳过卸载步骤。
3. 保留 Codex 的新解压目录。重开宿主会话，核对当前账号、并发上限和项目配置。Windows 首次安装请先看[常见问题](troubleshooting.md#windows)。

发行版 0.1.1 包含 DSH 插件 2.9.7 和 Codex 插件 1.3.1。升级后，已有容器按[原封存期限](session-retention.md)保留。

## 卸载

等任务结束并关闭宿主与面板，在本版解压根目录执行对应命令。可重复运行。账号、任务记录和容器会保留。如需[删除账号](accounts.md)，请在卸载前操作。

| 宿主 | 命令 |
| --- | --- |
| Windows · DSH | `.\plugin\install.ps1 -Uninstall` |
| Windows · Codex | `.\codex\install.ps1 -Uninstall` |
| Linux · Codex | `sh codex/install.sh --uninstall` |
