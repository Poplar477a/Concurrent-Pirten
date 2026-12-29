# Pirten RC2 · Windows Codex CLI-Web

整包 1.0.0-rc2，Codex 插件组件 1.3.1。包含本机网页与完整终端面板。

## 安装前准备

需要 PowerShell 7、Node.js 22.5 以上、Python 3.11 以上、Git，以及支持本地 plugin marketplace 的 Codex CLI。隔离任务另需 Docker Desktop 的 Linux 容器引擎和可信镜像。请完整解压并保留 codex 与 plugin 两个目录。

## 安装与启动

在解压根目录运行，随后重开 Codex 会话。

~~~powershell
.\codex\install.ps1
.\codex\pirten.ps1 panel show
.\codex\pirten.ps1 web
~~~

浏览器打开 http://127.0.0.1:18732/，按 Ctrl+C 停止服务。终端无需网页，在同一目录运行 `.\codex\pirten.ps1 panel`。先导入官方 .sh 配置文本，再切换账号。导入不执行脚本，也不会派发任务。凭据由当前用户 DPAPI 加密存储，同一用户权限的程序仍可能解密。

## RC2 升级与安全边界

RC2 纳入隔离工作槽的敏感工具结果提前拦截与上游拒绝诊断。钩子仅安装到新建工作槽，不修改主指挥会话。格式检查可能误报或漏报，未覆盖所有出站内容。旧封存槽保持原规则。

内部组件号与 RC1 相同。升级时完整解压到新目录，等旧批次结束后重新运行安装器，再重开宿主会话。保留用户状态和旧目录，不进行全局 Docker 清理。安装后仍需保留本地市场引用的解压目录。

实际并发最高可配置 32 路，仍受账号确认额度、仓库设置和任务数限制。新 Docker 实际任务停止后封存 6 小时，本机用户索引保留最近 128 个不同会话 ID。容器释放后 ID 和批次证据仍在，ID 无法恢复已删除容器。Linux 凭据依赖内核密钥环且最长 6 小时，Windows 凭据依赖当前用户的 DPAPI。

## 已知限制

本包不含账号凭据、模型额度、宿主应用、Docker 镜像和完整测试目录。只使用可信引擎、镜像与业务代码。Docker 权限可能允许访问封存源码与对话，本机 local 模式不具备容器级隔离。

本轮验证环境为 Linux ARM64。Windows 启动与安装脚本可在 PowerShell 7 中做兼容性检查，Windows 原生 DSH、DPAPI 和 Docker Desktop 仍未通过目标机验收。开发机 Docker bridge 存在 DNS 超时，部分 cgroup 限额不可用。离线验收通过不能证明真实模型服务鉴权、额度或吞吐正常。
