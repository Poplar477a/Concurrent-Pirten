# RC2 四版本选择与升级

当前整包版本为 **1.0.0-rc2**。这是包含可安装运行文件的候选预发布，生产环境使用前仍需完成目标机验收。下载附件见[发布页](https://github.com/Poplar477a/Concurrent-Pirten/releases/tag/1.0.0-rc2)。

## 选择附件

| 平台与宿主 | ZIP 名称 | 操作界面 |
| --- | --- | --- |
| Windows DeepSeekHarness | `Pirten-Windows-DeepSeekHarness-1.0.0-rc2.zip` | DSH 原生工具和 Web |
| Windows Codex CLI | `Pirten-Windows-Codex-CLI-Web-1.0.0-rc2.zip` | Web 和终端 |
| Linux Codex CLI | `Pirten-Linux-Codex-CLI-Web-1.0.0-rc2.zip` | Web 和终端 |
| Linux Codex CLI，无浏览器 | `Pirten-Linux-Codex-CLI-CLI-1.0.0-rc2.zip` | 终端，去除 Web 组件 |

DSH 组件号为 2.9.7，Codex 组件号为 1.3.1。两者与 RC1 相同，版本文件不能单独证明已经安装 RC2。请核对附件 SHA-256，完整解压并重新安装。

## 校验与解压

下载对应 ZIP 及同一发布页的 `Pirten-SHA256SUMS.txt`。Linux 可在全部附件所在目录执行下列命令。只下载一个 ZIP 时，核对清单中该文件的一行即可。

~~~sh
sha256sum --check Pirten-SHA256SUMS.txt
~~~

Windows PowerShell 使用以下命令计算已下载 ZIP 的摘要，与清单对应行逐字核对。

~~~powershell
Get-FileHash .\Pirten-Windows-Codex-CLI-Web-1.0.0-rc2.zip -Algorithm SHA256
~~~

解压到长期保留的新目录，保留整个目录结构。不要将发行包覆盖到业务仓库或混入其他版本。Codex 本地市场会引用解压目录，安装后仍应保留它。ZIP 不包含账号、模型额度、宿主应用、Docker 镜像和完整测试目录。

## 安装与升级

1. 等待现有批次结束并关闭对应面板。保留旧安装目录和用户状态，不执行全局 Docker 清理。
2. 完整解压 RC2，按下表从解压根目录运行安装器。
3. 重新打开 DSH 或 Codex 会话。Codex 安装器会重新登记市场路径并刷新插件缓存，即使内部组件号未改变也应执行。
4. 打开面板核对账号与并发。导入账号后仍需单独切换，导入本身不派发任务。重新检查项目镜像、doctor 和计划，再决定是否实际派发。

| 版本 | 安装命令 | 状态入口 |
| --- | --- | --- |
| [Windows DSH](editions/Windows-DeepSeekHarness.md) | `.\plugin\install.ps1` | `.\plugin\open-dashboard.ps1` |
| [Windows Codex Web](editions/Windows-Codex-CLI-Web.md) | `.\codex\install.ps1` | `.\codex\pirten.ps1 panel show` 或 `web` |
| [Linux Codex Web](editions/Linux-Codex-CLI-Web.md) | `./codex/install.sh` | `./codex/pirten panel show` 或 `web` |
| [Linux Codex CLI](editions/Linux-Codex-CLI-CLI.md) | `./codex/install.sh` | `./codex/pirten panel show` |

Linux 执行位丢失时可用 `sh codex/install.sh` 和 `sh codex/pirten`。Web 默认监听 `127.0.0.1:18732`，DSH 和 Codex 面板应分开启动。

## 数据与兼容性

升级不迁移两端账号，不清空批次和最近 128 条会话 ID，也不改变已封存容器的期限。敏感工具结果钩子只提供给新版本创建的新工作槽。旧容器继续保持原脚本与身份摘要。

[会话保留](session-retention.md)说明封存、凭据有效期和 ID 数量轮换之间的区别。[终端命令](editions/terminal.md)覆盖无浏览器的查看与操作。[Codex 指南](../codex/README.md)介绍初始化、候选验收及显式补发。

## 验证范围

[RC2 验证记录](releases/1.0.0-rc2-validation.md)区分 Linux 实际运行、PowerShell 跨平台检查和 Windows 尚未验证的路径。该版本不代表 Windows 原生 DSH、DPAPI、Docker Desktop、真实服务计费和当前宿主网络均已通过验收。

## 从源码构建

在 main 或对应标签的 Git 副本中执行。发行 ZIP 不含这些维护脚本。

~~~sh
python -B tools/verify.py
python -B tools/sync_budget.py
python -B tools/build_editions.py /path/to/output --release 1.0.0-rc2
python -B tools/verify_release.py /path/to/output --release 1.0.0-rc2 --image sha256:替换为可信本地镜像完整ID
~~~

[开发指南](development.md)提供完整回归和工具链要求。历史 RC1 内容见[原发布记录](releases/1.0.0-rc1.md)。
