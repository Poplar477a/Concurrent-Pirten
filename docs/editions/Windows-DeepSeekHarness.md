# Pirten 0.1.2 · Windows 版 DeepSeek Harness

**DSH 2.9.8** · 原生插件与网页面板，包含离线 Zod 依赖。

需要已初始化的 DSH 桌面配置、PowerShell 7、Node.js 22.5 以上、Git 和 Python。运行隔离任务还需要本地 Docker、隔离仓和 `plugin/isolation.mjs` 指定的镜像。

## 安装

等当前批次结束后关闭 DSH，将安装包完整解压到新目录。在解压根目录用 PowerShell 7 运行安装器。它会备份当前用户的桌面配置。

~~~powershell
.\plugin\install.ps1
~~~

## 启动

重启 DSH，选择 **Pirten 隔离开发** 预设。按 `plugin/SKILL.md` 核对工作区和账号。

打开[本机面板](http://127.0.0.1:18732/)，或运行下面的脚本。先关闭占用同一端口的 Codex 面板。

~~~powershell
.\plugin\open-dashboard.ps1
~~~

升级时请使用新包中的安装器。若看不到预设，检查当前用户的桌面配置和插件目录中的 `dashboard.log`。

## 卸载

等任务结束，关闭 DSH 和面板，在解压根目录运行以下命令。

~~~powershell
.\plugin\install.ps1 -Uninstall
~~~

卸载会撤销 Pirten 预设及其对子代理的禁用设置，移除桌面配置中的插件依赖和受管文件。账号、任务数据、配置备份和用户添加的文件会保留。
