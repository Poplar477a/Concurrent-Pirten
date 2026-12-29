# Pirten · Windows DeepSeekHarness 2.9.7

本地开发版。完整解压，保留 plugin 内的模板和离线 Zod 依赖。需要已初始化的 DeepSeek Harness 桌面配置、PowerShell 7、Node.js 22.5 以上、Git、Python 和原生插件要求的 Docker 隔离仓与预置镜像。具体镜像摘要见 plugin/isolation.mjs。压缩包不含宿主、账号和镜像。

1. 关闭 DSH，在解压根目录用 PowerShell 7 运行下列安装命令。安装器会备份当前用户的配置，并在托管配置中停用 DSH 自带的子代理工具。
2. 重启 DSH，使用 Pirten 预设。按 plugin/SKILL.md 检查工作区和当前账号。打开面板可查看调用、暂停、交接和封存槽位。
3. 需要卸载时运行下方最后一条命令。卸载会移除托管注册，保留用户数据。

~~~powershell
.\plugin\install.ps1
.\plugin\open-dashboard.ps1
# 仅卸载时执行
# .\plugin\install.ps1 -Uninstall
~~~

原生面板与独立 Codex Web 都使用本机 18732 端口，请分开启动。两端的账号和状态各自独立。

## 会话 ID

DSH 在收槽核验和同一会话补发时，向 `~/.dsh/state/pirten/recent-sessions.json` 登记工作槽会话 ID。相同 ID 置顶，最多保留最近 128 个。原生槽位封存 6 小时，释放容器后保留索引。旧对话如果已删除且未记录 ID，不能从调用数还原。
