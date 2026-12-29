TurboDesk · Linux 快速开始

1. 用 uname -m 确认架构：x86_64 选 amd64，aarch64 选 arm64。将 tar.gz
   解压到自己的固定目录，不要使用 sudo。用终端进入该目录，运行 ./TurboDesk 。
   如解压工具未保留执行权限，先运行 chmod u+x TurboDesk *.sh 。
2. 程序会在 127.0.0.1:8787 启动本地代理并打开工作台。如果窗口或浏览器
   没有打开，检查 Chromium 或 xdg-open 及默认浏览器，再次运行 ./TurboDesk 。
   手动访问 http://127.0.0.1:8787/dashboard 不会自动获得服务商管理权限。
3. 选择或添加可信服务商，输入其 API 密钥，选择协议和模型后发送消息。
   请求可能产生上游费用。外部客户端请复制相应的本地地址并单独填写密钥。

关闭浏览器窗口不会停止代理。终端启动时请保持进程运行，或启用登录自启。
可在解压目录运行以下命令：
  ./TurboDesk                 启动或重新打开已有工作台
  ./TurboDesk --background    只运行代理，不打开窗口
  ./TurboDesk --stop          停止本地代理

可选：登录图形桌面后自动运行代理（桌面需支持 XDG 自启动）
  ./install-autostart.sh      启用当前用户登录自启，下次登录时只启动代理
  ./uninstall-autostart.sh    取消自启，不会停止正在运行的代理
  自启项位于 ~/.config/autostart/com.taku.TurboDesk.desktop，指向解压目录。
  如需移动目录，请先取消自启并停止代理，移动后再按需开启自启。

服务商配置：~/.config/TurboDesk/providers.json。不要把密钥写入该文件。
若已设置 XDG_CONFIG_HOME，配置和自启项使用该目录代替 ~/.config 。
卸载前请按需清除工作台中保存的密钥，再取消自启、停止代理并删除解压目录。
删除程序不会清除上述配置或浏览器站点数据。
