# CWM 助手

运行于浏览器所在电脑，为 CWM 网页提供本机 Git、Workspace 和工具操作。
需要 Node.js 24 LTS、Git 2.38 或更高版本。首版支持 macOS/Windows 的 Chrome/Edge。

```sh
npm install -g cwm-assistant@0.1.0
cwm-assistant setup
```

初始化时输入可信 HTTPS 工作台地址（同机开发可用 HTTP localhost），确认用户级自启动，
将一次性配对码输入网页。程序只监听 loopback。npm 安装本身不注册自启动。

公共 npm 发布之前，请使用项目构建的 `.tgz` 验收包，不要安装来源不明的同名包。

`status` 查询状态，`doctor` 检查配置，`pair` 创建新配对码，`logs` 查看日志。
`stop` 停止并关闭自启动；`start` 再次启动；`autostart enable` 恢复自启动。
运行中的本地任务完成或取消之前，不要更新。卸载前运行 `cwm-assistant uninstall`，
再运行 `npm uninstall -g cwm-assistant`。卸载保留用户仓库和 Workspace。
