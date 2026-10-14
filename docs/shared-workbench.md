# 统一网站与本地助手

工作台、需求、版本和仓库登记由一个共享 Web 服务管理。设置、目录、工具命令、模型 API 凭证、Agent 原始会话和执行日志归当前账号的设备所有。

```text
浏览器（账号会话、当前设备选择）
        │ HTTPS
共享 Web 服务 ── 服务端 SQLite（共享业务登记、账号、设备归属）
        │ 已配对、由助手发起的 WSS
本地助手（当前 OS 用户的私有状态、系统凭证库）
        ├── Git / 本机 Workspace
        ├── Cursor / Claude Code / Codex / OpenCode 会话
        └── 工具启动 / 模型网关 / 私有审查日志
```

SQLite 只能放在共享服务所在机器的本地磁盘。客户端通过 HTTP API 访问，不把 SQLite 文件放到网络共享目录。

## 启动共享网站

安装 Node.js 22.12+ 和 Git。在本仓库执行 `npm ci`、`npm run build`。共享服务使用独立数据根目录，默认 `./shared-data`，端口 `46322`；原单机服务仍使用 `46321`。

macOS / Linux 首次启动：

```sh
export CWM_SHARED_ROOT="/absolute/path/to/shared-data"
export CWM_PUBLIC_ORIGIN="http://localhost:46322"
export CWM_ADMIN_USERNAME="admin"
read -s CWM_ADMIN_PASSWORD
export CWM_ADMIN_PASSWORD
npm run shared
```

管理员密码至少12个字符，首次创建账号时使用；后续启动不重置账号密码。生产服务启动构建文件 `node apps/shared-server/dist/main.js`。密码只保存 scrypt 哈希，登录使用 HttpOnly、SameSite Cookie 与 SQLite 会话存储。

对外服务设置 `CWM_PUBLIC_ORIGIN=https://实际网站域名`。用本机反向代理终止 TLS 并转发至 `127.0.0.1:46322`，支持 `/api/devices/connect` WebSocket Upgrade，传递 Host 和 `X-Forwarded-Proto: https`。服务只信任回环地址的代理头。所有浏览器写请求都检查配置的网站 Origin。需要更改端口时设置 `CWM_SHARED_PORT`；通常保留默认监听回环地址。没有配对设备的用户仍可管理共享业务数据。

局域网直接访问时，将 `CWM_SHARED_HOST` 设置为 `0.0.0.0`，`CWM_PUBLIC_ORIGIN` 设置为 `http://本机局域网IP:端口`。附加访问地址通过逗号分隔的 `CWM_ALLOWED_ORIGINS` 指定，例如 `http://127.0.0.1:46321,http://localhost:46321`，这样本机地址和局域网地址都能登录与保存。只接受完整 HTTP(S) 来源，不支持通配符；CORS 预检仅允许声明的方法与请求头，账号及设备权限检查保持有效。HTTPS 主站不接受 HTTP 附加来源。不同主机地址的浏览器登录 Cookie 独立；IP 变化后需更新配置并重新加载服务。远程本地助手仍要求 HTTPS。

管理员登录后，在“设置 → 邀请成员”生成单次邀请码，24小时有效。成员使用邀请码注册自己的账号。当前版本为 admin/member 两类账号；业务数据由成员共同维护，私有数据按账号和设备隔离。

## 客户端自动连接

在已配置自动客户端的服务运行电脑上，对应账号只需打开工作台并登录。客户端在后台识别该电脑的 Workspace 存储目录、已存在的挂载和安装的 Agent。

另一台电脑通过局域网浏览器访问时，不会自动获得该电脑的文件系统访问能力。没有关联设备的账号仍可管理共享工作台、需求、版本和仓库；设置页显示各配置区及本地访问不可用的原因，不再一直显示“正在连接本机”。Windows 浏览器访问 Mac 上的网站时，克隆、建目录和目录保存由 Windows 上的本地执行进程完成。网站不保存 `C:\Workspaces` 这类本机路径，Mac 上的进程也不会创建它。

当前电脑的运行服务已启用自动客户端，继承原单机工作台的指定目录、工具及模型配置。历史 Workspace 按原共享实体 ID 自动关联，原文件不改写，其他账户仍显示虚拟 Workspace。若用户取消本地挂载，重启不会强行重新关联。

目录在当前设备的“设置 → 本地目录”中指定，只写在该设备的私有配置里。同一账号的另一台电脑保留自己的目录。模型 API 仍在自己的配置中保存。高级工具路径可选，通常由客户端自动检测。切换根目录只影响这台设备之后的新挂载，原有挂载保持原位置。页面的工具选择只显示本机可用项。

客户端必须运行在实际存放仓库的电脑上。共享网站保留业务数据，浏览器不会代替客户端执行本机 Git 或读取其他电脑的会话。账户与设备归属检查继续有效，不能把服务器运行账户的目录当成所有成员的本地目录。

安装/运行环境维护者可通过 `CWM_LOCAL_CLIENT=1` 启用随工作台启动的自动客户端，用 `CWM_LOCAL_OWNER` 指定此 OS 运行账户对应的网站账号。这是运行环境配置，不是用户的配对流程。各系统继续使用自己的文件路径、工具启动方式和系统凭证库。

## Workspace 本地状态

共享 Workspace 的 ID 独立于绝对文件路径。共享数据库只保存便携定义，持久化的 `kind` 为 virtual；接口按当前账号选中的设备绑定推导本地状态。

- 未绑定当前设备：虚拟。另一个用户已挂载不会改变自己的状态。
- 已绑定、文件存在：本地；仓库目录缺失单独标为“路径缺失”。
- 助手离线：保留最后确认的本地绑定，标为离线，不返回缓存的私有路径。
- 文件已删除、助手重新检查：当前设备恢复为虚拟；共享登记保留。

在 Workspace 页面点击“挂载到本机”，留空文件路径会按共享仓库定义从远端准备源码并创建目录。填写本机已有 `.code-workspace` 文件的绝对路径可关联已有目录；仓库别名和分支必须与共享定义一致。关联把 `codeWorkspace.sharedId` 写入配置文件，保留原有其他字段。成功发布文件后才确认绑定。

“解除本机绑定”只移除当前设备的绑定，不删除本机目录、Git 分支或共享 Workspace。删除共享 Workspace 只删除共享登记，本机文件保留。在当前设备上保存挂载会更新共享登记，并在该设备上创建目录、执行 Git。其他设备已有的目录和分支不会自动改动，需要在那些设备上再次保存。有未提交改动时停止切换分支，已经创建的目录保留。

根目录变化只影响当前设备之后的新挂载。它不切换共享数据库，也不会删除已绑定记录。这与原单机模式“根目录切换整个数据域”的行为有意区分，单机模式原有语义保留。

提交对比在当前助手上执行，按仓库的共享 `commitCompareBranch` 拉取远端最新引用计算差异。未推送提交和原始会话只对设备所有者可见。会话状态从本机工具存储读取，处理中、已中断等状态不由用户标记。

## 模型、审查和通知

设置页面的路径、工具、模型及通知配置都路由到当前账号的选中设备。密钥仅在请求中转时短暂通过 HTTPS/WSS，共享服务不持久化请求体或密钥。助手使用系统凭证库保存，模型列表和连接测试也在助手上请求网关。

版本完整性审查由当前设备获取远端 Git 快照并执行。原始日志与生成的审查 Workspace 留在执行设备；审查进度和任务只对执行者可读。最终报告去除本机路径、私有错误诊断后写入共享业务数据库，成员都可阅读。共享配置变化后，报告按输入快照判断过期。

通知渠道配置和测试属于设备私有设置。测试会按用户点击发送到配置的群。审查报告的预览、确认推送与发送记录也由当前设备处理，使用该设备私有的机器人凭证；未配置时不发送。

## 从现有单机数据迁移

导入是复制到独立共享数据目录，不修改原数据库；先停止对源数据库的业务写入并保留备份。命令支持 dry run，空共享数据域才允许第一次导入，以免按相同名字误合并。重复导入同一来源按业务实体 ID 的指纹识别，不重复创建。

```sh
npm run shared:import -- /absolute/path/to/old/.workbench/workbench.sqlite /absolute/path/to/shared-data --dry-run
npm run shared:import -- /absolute/path/to/old/.workbench/workbench.sqlite /absolute/path/to/shared-data
```

复制需求、版本、验收项、仓库与分支定义、Workspace 和关联关系，保留已有实体 ID。仓库本地路径、挂载目录、配置文件路径、私有设置、凭证引用、会话、原始审查快照及任务日志不复制。历史审查只导入结果摘要，原始证据继续保留在原设备。命令会列出没有 remoteUrl 的仓库，需在共享仓库管理补充远端地址。

迁移之后，原设备的自动客户端会按已共享的实体 ID 识别已有 Workspace 文件，无需重新克隆、移动代码或逐个配对。失败导入会回滚整个共享数据库事务。回退时停共享服务，继续原单机服务及原数据目录；已挂载源码仍在本机。

## 验证

```sh
npm run typecheck
npm run build
node --import tsx --test test/shared-workbench.test.mjs test/automatic-local-client.test.mjs test/agent-sessions.test.mjs test/agent-session-status.test.mjs test/workbench-session-client.test.mjs
```

自动化覆盖账号/设备越权、一次性邀请码、Origin检查、不同用户与设备本地状态、断线、私有路由、原目录关联和解除、迁移过滤、审查在设备运行及报告去除路径、OS 存储位置和带特殊字符的启动参数。

CI `.github/workflows/shared-workbench.yml` 在 macOS、Windows、Linux 上运行构建、类型和专项回归。当前本机完成 macOS 执行；Windows/Linux 真实桌面验收仍需各系统安装工具和凭证库后运行：自动连接、挂载、打开 IDE/Agent、中断恢复状态、模型保存测试、断线与重新连接。CI 测试不声称验证已安装桌面应用的行为。
