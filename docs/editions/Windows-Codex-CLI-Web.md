# Pirten 0.1.1 · Windows 版 Codex CLI

**Codex 插件 1.3.1** · 终端与网页面板。

需要 PowerShell 7、Node.js 22.5 以上、Python 3.11 以上、Git 和支持本地插件市场的 Codex CLI。隔离任务还需要 Docker Desktop 的 Linux 容器引擎。

## 安装

将完整安装包解压到长期保留的目录。在解压根目录运行下列命令，升级时也要重新执行。

~~~powershell
.\codex\install.ps1
~~~

重开 Codex 会话，运行 `.\codex\pirten.ps1 panel show` 查看当前状态。

## 启动面板

- **终端**　运行 `.\codex\pirten.ps1 panel`。
- **网页**　运行 `.\codex\pirten.ps1 web`，打开 [127.0.0.1:18732](http://127.0.0.1:18732/)。按 Ctrl+C 停止。与 DSH 面板分开启动。

Windows 使用当前用户的 DPAPI 保存凭据。同一用户权限下的程序可能解密这些数据。

## 卸载

等任务结束并关闭面板。在解压根目录运行以下命令，然后重开 Codex 会话。

~~~powershell
.\codex\install.ps1 -Uninstall
~~~

卸载会移除插件注册和缓存。仅在确认 `pirten-local` 是 Pirten 独占的本地市场时，才一并移除市场。解压目录、账号和任务数据会保留。
