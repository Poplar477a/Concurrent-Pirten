# Pirten · Linux Codex CLI-Web 1.3.1

本地开发版，含完整终端面板和本机网页。请完整解压，在解压根目录运行。若解压工具丢失执行位，可先在命令前加 sh。第一条命令仅用于安装或更新本地市场插件，安装后重开 Codex 会话。

~~~sh
./codex/install.sh
./codex/pirten panel
./codex/pirten web
~~~

网页运行时打开 http://127.0.0.1:18732/ 。按 Ctrl+C 停止服务，终端可继续操作。请用同一 Linux 用户运行两个入口。导入需要 keyutils 和内核密钥环，凭据最长保留 6 小时，重启失效。过期后换新备注导入并切换。同一用户权限的程序可能访问密钥环。
