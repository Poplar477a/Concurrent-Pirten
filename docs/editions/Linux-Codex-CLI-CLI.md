# Pirten 0.1.1 · Linux 版 Codex CLI

**Codex 插件 1.3.1** · 纯终端版，适合没有浏览器的主机。包内不含网页和 HTTP 服务。

需要 Node.js 22.5 以上、Python 3.11 以上、Git 和支持本地插件市场的 Codex CLI。临时面板账号需要 `keyutils` 和用户密钥环，隔离任务需要本地 Docker。

## 安装与启动

将 ZIP 完整解压到新目录，安装后请保留该目录。

**从旧版升级**　等任务结束，关闭面板并保留旧目录。在新目录先运行 `sh codex/install.sh --uninstall` 解除旧市场注册，再执行下方安装命令。首次安装可直接执行下方命令。

~~~sh
./codex/install.sh
~~~

重开 Codex 会话，用同一 Linux 用户启动终端面板。

~~~sh
./codex/pirten panel
~~~

缺少执行权限时可用 `sh codex/install.sh` 和 `sh codex/pirten panel`。可在导入命令末尾选择 temporary 或 permanent。临时凭据最长 6 小时，重启可能提前失效，永久凭据在本机加密保存至主动删除。

## 卸载

等任务结束并关闭面板。在解压根目录运行以下命令，然后重开 Codex 会话。

~~~sh
sh codex/install.sh --uninstall
~~~

卸载会移除插件注册和缓存。仅在确认 `pirten-local` 是 Pirten 独占的本地市场时，才一并移除市场。解压目录、账号和任务数据会保留。
