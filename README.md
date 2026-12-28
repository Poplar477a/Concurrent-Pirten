# 平台与部署参考

本分支保存宿主源码、旧容器配套脚本、技能示例及安装时生成的文件。现行插件的开发入口在 main。这里的脚本不会由 main 自动加载。

- pirten-box-runtime 源自 Windows 宿主运行时。Dockerfile 中的外部 CLI 版本没有完全固定，无法保证重建相同镜像。
- runtime/opt/pirten-runtime 保存 vault 原有的初始化脚本。当前计数器的唯一维护位置为 main 的 runtime/check_calls.py。两版入口脚本不同。
- support/registered 中的渲染结果只用于比对。profile-fragment.json 不能覆盖用户整个配置。实际注册由 main 的 plugin/install.ps1 按模板合成。
- support/parallel-codex-dispatch 保存安装快照。现行规则以 main 下 plugin/dispatch-rules.md、plugin/SKILL.md 和两份 worker 模板为准。
- support/workspace-template 是容器工作区模板，不能作为宿主的全局指令。
- 两份 coverage.tsv 保留了 r2 归档当时的路径。用 main 下 audit/r2-paths.tsv 查询现在的分支与位置。

在本分支的 pirten-box-runtime 目录运行 `python -B -m unittest test_host_key_proxy test_host_download_proxy` 可复测宿主代理。
