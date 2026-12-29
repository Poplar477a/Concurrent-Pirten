# Pirten · Windows Codex CLI-Web 1.3.1

1.0.0-rc1 预发布，Codex 插件组件版本为 1.3.1，含完整终端面板和本机网页。使用 PowerShell 7，在解压根目录运行。请保留整个目录，启动脚本会读取旁边的 plugin 模块。第一条命令仅在安装或更新本地市场插件时使用。安装后重开 Codex 会话。

~~~powershell
.\codex\install.ps1
.\codex\pirten.ps1 panel
.\codex\pirten.ps1 web
~~~

网页运行时打开 http://127.0.0.1:18732/ 。按 Ctrl+C 关闭服务，终端仍可使用。导入的凭据由当前 Windows 用户的 DPAPI 加密保存在用户目录。同一用户权限的程序可能解密凭据。请勿共享状态目录。以下命令中的启动器请用 PowerShell 形式替换，Docker 需要本地 Linux 容器引擎。

## 验证范围

本包不含账号凭据、会话索引、宿主应用或 Docker 镜像。既有开发验证达到 8 路，本次只读代码审查确认 32 个实际容器同时运行，32 槽均产生模型调用。27 槽待审、5 槽受阻，不能视为整批审查通过。当前 Linux 开发机的 Docker 网桥仍有 DNS 超时，缺少部分 cgroup 限额能力。请在目标机检查网络、资源限制和可用磁盘。Windows 原生 DSH 和 DPAPI 尚未完成目标机验证。
