TurboDesk · Windows 快速开始

1. Intel 或 AMD 64 位电脑选 amd64，Windows on ARM 选 arm64。将整个 ZIP
   解压到自己的固定目录，不要在压缩包内直接运行。无需管理员权限。
2. 双击 TurboDesk.exe。程序会在 127.0.0.1:8787 启动本地代理并打开工作台。
   如需管理服务商，请从程序打开窗口。手动访问 http://127.0.0.1:8787/dashboard
   不会自动获得管理权限。浏览器需要支持 Web Crypto，建议使用当前版本的 Edge。
3. 选择或添加可信服务商，输入其 API 密钥，选择协议和模型后发送消息。
   请求可能产生上游费用。外部客户端请复制相应的本地地址并单独填写密钥。

关闭窗口不会停止代理。再次双击即可打开已有工作台。
在解压目录打开 PowerShell，可执行以下命令：
  .\TurboDesk.exe --background    只运行代理，不打开窗口
  .\TurboDesk.exe --stop          停止本地代理

可选：登录后自动运行代理
  双击 install-autostart.cmd，在当前用户的“启动”文件夹创建指向此目录的
  TurboDesk 快捷方式。下次登录时只启动代理；不会安装系统服务。
  双击 uninstall-autostart.cmd 取消自启，不会停止正在运行的代理。
  如需移动目录，请先取消自启并停止代理，移动后再按需开启自启。

服务商配置：%APPDATA%\TurboDesk\providers.json。不要把密钥写入该文件。
卸载前请按需清除工作台中保存的密钥，再取消自启、停止代理并删除解压目录。
删除程序不会清除上述配置或浏览器站点数据。
