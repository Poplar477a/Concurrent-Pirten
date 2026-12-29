# Pirten RC2 · Windows DeepSeekHarness

整包 1.0.0-rc2，DSH 组件 2.9.7。原生 DSH 插件和 Web 面板，包含离线 Zod。

## 安装前准备

需要已初始化的 DeepSeekHarness 桌面配置、PowerShell 7、Node.js 22.5 以上、Git、Python、本地 Docker 以及原生插件的隔离仓与预置镜像。具体固定镜像见 plugin/isolation.mjs。安装器不创建账号、宿主配置或镜像。

## 安装与打开面板

关闭 DSH，完整解压后在包根目录用 PowerShell 7 运行。

~~~powershell
.\plugin\install.ps1
.\plugin\open-dashboard.ps1
~~~

安装器备份并更新当前用户的桌面配置。重启 DSH，选择 Pirten 预设，先按 plugin/SKILL.md 核对工作区与账号。面板监听 http://127.0.0.1:18732/，与独立 Codex 面板不能同时占用同一端口。

只在需要卸载注册时运行以下命令，用户数据继续保留。

~~~powershell
.\plugin\install.ps1 -Uninstall
~~~

## RC2 升级与安全边界

RC2 纳入隔离工作槽的敏感工具结果提前拦截与上游拒绝诊断。钩子仅安装到新建工作槽，不修改主指挥会话。格式检查可能误报或漏报，未覆盖所有出站内容。旧封存槽保持原规则。

内部组件号与 RC1 相同。升级时完整解压到新目录，等旧批次结束后重新运行安装器，再重开宿主会话。保留用户状态和旧目录，不进行全局 Docker 清理。安装后仍需保留本地市场引用的解压目录。

实际并发最高可配置 32 路，仍受账号确认额度、仓库设置和任务数限制。新 Docker 实际任务停止后封存 6 小时，本机用户索引保留最近 128 个不同会话 ID。容器释放后 ID 和批次证据仍在，ID 无法恢复已删除容器。Linux 凭据依赖内核密钥环且最长 6 小时，Windows 凭据依赖当前用户的 DPAPI。

## 已知限制

本包不含账号凭据、模型额度、宿主应用、Docker 镜像和完整测试目录。只使用可信引擎、镜像与业务代码。Docker 权限可能允许访问封存源码与对话，本机 local 模式不具备容器级隔离。

本轮验证环境为 Linux ARM64。Windows 启动与安装脚本可在 PowerShell 7 中做兼容性检查，Windows 原生 DSH、DPAPI 和 Docker Desktop 仍未通过目标机验收。开发机 Docker bridge 存在 DNS 超时，部分 cgroup 限额不可用。离线验收通过不能证明真实模型服务鉴权、额度或吞吐正常。
