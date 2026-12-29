## 终端命令

从解压根目录启动面板。Windows 运行 `.\codex\pirten.ps1 panel`，Linux 运行 `./codex/pirten panel`。在交互菜单里输入下表命令。

| 操作 | 输入 |
| --- | --- |
| 查看概览、账号、仓库或调用记录 | `show`、`accounts`、`repos`、`history` |
| 将第 2 个有效账号永久保存、删除第 2 个导入账号 | persist 2、delete 2 |
| 导入配置、切换到第 2 个账号 | `import`、`switch 2` |
| 将当前账号的并发上限设为 8 | `limit 8` |
| 暂停新批次 24 小时、解除手动暂停 | `pause`、`resume` |
| 查看第 1 批及其第 7 槽 | `batch 1`、`task 1 7`、`handoff 1 7` |
| 查看本机最近 128 个会话 ID | `sessions` |

**首次导入**　输入 `import`，按提示选择官方 `.sh` 文件、填写备注和实际额度。脚本只按文本读取，最大 128 KiB，请存放在仓库外。用 `accounts` 核对序号后再 `switch`。导入和切换都不会派发任务。源码开发版可选择 temporary 或 permanent，详见[账号保留与删除](../accounts.md)。

**从命令行调用**　把子命令接在 `panel` 后，例如 `./codex/pirten panel show`。非交互写操作需在末尾加 `--confirm`。持续监控用 `panel watch`，每两秒刷新一次，按 Ctrl+C 退出。账号和批次序号从 1 开始，操作前先刷新。

## 首次预检

将路径换成已有提交、工作树干净的 Git 仓库。首次构建镜像需要联网。下列示例使用已切换的面板账号，只做预检。

**PowerShell 7**

~~~powershell
$Repo = 'F:\Projects\your-repo'
docker build -t pirten-codex:1 ./codex
$Image = docker image inspect --format '{{.Id}}' pirten-codex:1
.\codex\pirten.ps1 --repo $Repo --image $Image init docker
.\codex\pirten.ps1 --repo $Repo --account doctor
.\codex\pirten.ps1 --repo $Repo --account plan ./codex/examples/plan.json
~~~

**Linux**

~~~sh
repo=/path/to/your/repo
docker build -t pirten-codex:1 ./codex
image=$(docker image inspect --format '{{.Id}}' pirten-codex:1)
./codex/pirten --repo "$repo" --image "$image" init docker
./codex/pirten --repo "$repo" --account doctor
./codex/pirten --repo "$repo" --account plan ./codex/examples/plan.json
~~~

`plan` 返回 `dispatched: false`。账号与仓库分别限流，仓库上限用 `--repo <路径> limit 8` 设置。实际并发还受计划和本阶段独立任务数限制。

## 派发与回收

- 把 `codex/examples/plan.json` 复制到仓库外，改成实际任务后重新预检。确认代码授权和费用后再执行 `run`。`run`、`next`、`emergency` 都会请求模型。
- `panel handoff` 仅供浏览。用 `--repo <路径> handoff` 取得 `batch` 和 `receipt`，分别检查交接正文、补丁和调用记录，再决定是否验收和暂存。
- Docker 工作槽停机后封存 6 小时。有 Docker 权限的用户可读取其中的源码和对话。到期后保留索引和批次证据，仅凭 ID 无法恢复容器。
- 遇到上游凭据拒绝，先核查内容，避免重复发送相同历史。工作槽的格式筛查可能漏报，勿把凭据写入计划、对话和 Git。

源码开发版支持 panel export <批次序号> <槽位序号> --confirm，导出受阻现场并显示归档摘要。归档可能含项目敏感数据，默认排除账号、原始对话和运行配置。
