# Pirten · Linux Codex CLI-CLI 1.3.1

本地开发版，纯终端运行，不包含网页、浏览器脚本或面板 HTTP 服务。完整解压后在解压根目录运行。若解压工具丢失执行位，可先在命令前加 sh。第一条命令仅用于安装或更新本地市场插件，安装后重开 Codex 会话。

~~~sh
./codex/install.sh
./codex/pirten
./codex/pirten panel show
~~~

导入需要 keyutils 和内核密钥环，凭据最长保留 6 小时，重启失效。过期后换新备注重新导入并切换。同一用户权限的程序可能访问密钥环。已有本机面板配置可直接沿用。
