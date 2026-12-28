# Air-Gapped Sandbox Runtime (`E:\pirten-box-runtime`)

本目录位于隔离工作区 `E:\pirten-workspace` 之外，**永不挂载进入隔离容器**（`-RuntimeImage parser` 仅只读挂载两个无密钥脚本文件）。

## 三通道物理隔离架构

| 通道 | 容器内入口 | 宿主机进程 | 职责与安全边界 |
| --- | --- | --- | --- |
| **1. 外部开发/训练模型** | `http://127.0.0.1:18080` | `host_key_proxy.py` | 仅放行 Pirten 推理白名单路径；真实 Key 仅驻留宿主机内存，0 字节进容器 |
| **2. 项目测试 API** | `http://127.0.0.1:18081/v1` | `host_key_proxy.py` | 显式 `-EnableTestApi` 开启；复用宿主机内存 `COMMANDCODE_API_KEY` / `DEEPSEEK_API_KEY`，0 字节进容器 |
| **3. 独立数据/依赖下载** | `http://127.0.0.1:18082` (`HTTP_PROXY`/`HTTPS_PROXY`) | `host_download_proxy.py` | 显式 `-EnableDownloadProxy` 开启；**完全独立零密钥进程**；严格域名白名单 + 仅公网 IP 防 SSRF + 仅 443 端口 + 单连接 `64 KiB` 上行熔断防外传 + 只读 `/fetch?url=...` 接口；容器内自动配置 `NO_PROXY=127.0.0.1,localhost` |

容器始终运行于 **`--network none`**（无 `eth0`、无默认路由、无 DNS）、`--read-only`、`--cap-drop=ALL`、`no-new-privileges`、非 root（`uid 1000`）。

## 常用启动命令

```powershell
# 1. 交给外部模型开发（18080 Pirten + 18081 CommandCode 测试 API + 18082 独立下载代理）
& "E:\pirten-box-runtime\start-airgap-box.ps1" -Workspace "E:\pirten-workspace" -Tool codex -EnableTestApi -EnableDownloadProxy

# 2. 追加临时可信数据集域名（严格精确域名，禁止通配符/IP）
& "E:\pirten-box-runtime\start-airgap-box.ps1" -Workspace "E:\pirten-workspace" -Tool codex -EnableTestApi -EnableDownloadProxy -DownloadExtraDomains "datasets.example.org"

# 3. 极限只读下载模式（彻底关闭 CONNECT，仅允许 GET/HEAD http://127.0.0.1:18082/fetch?url=https://...）
& "E:\pirten-box-runtime\start-airgap-box.ps1" -Workspace "E:\pirten-workspace" -Tool shell -EnableDownloadProxy -DownloadFetchOnly

# 4. document-parser 完整 Python 运行时 + 测试 API + 独立下载代理
& "E:\pirten-box-runtime\start-airgap-box.ps1" -Workspace "E:\pirten-workspace" -RuntimeImage parser -Tool shell -EnableTestApi -EnableDownloadProxy

# 5. 纯离线模式（--network none，三条通道全部关闭）
& "E:\pirten-box-runtime\start-airgap-box.ps1" -Workspace "E:\pirten-workspace" -Tool shell -OfflineOnly
```

### 容器内使用独立下载代理示例

```bash
# 标准工具自动识别 HTTP_PROXY / HTTPS_PROXY=http://127.0.0.1:18082（已排除 127.0.0.1）
curl -sSfI https://pypi.org/simple/pytest/
curl -sSfL https://raw.githubusercontent.com/python/cpython/main/LICENSE -o /tmp/license.txt

# 也可显式走零 POST 只读 /fetch 接口
curl -sSf "http://127.0.0.1:18082/fetch?url=https://raw.githubusercontent.com/python/cpython/main/LICENSE" -o /tmp/license2.txt
```
