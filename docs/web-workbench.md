# Code Workspace Web 工作台

Web 工作台面向 macOS 和 Windows，通过浏览器管理需求、版本、仓库与 Code Workspace。

“本机”指安装并运行客户端的电脑。运行 API、数据库和后台任务的电脑称为“服务端机器”。两者可以是不同电脑。目录选择、克隆、worktree、打开工具和 Agent 会话必须发生在客户端所在电脑。Linux 不属于当前正式支持范围。

## 启动

需要 Node.js 22.12 或更高版本、Git，以及 Python 3.12 或更高版本、PostgreSQL 17、uv。Windows 安装 Git for Windows 并将 git.exe 加入 PATH。

```bash
make infra-up
make migrate
make dev-api
make dev-web
make dev-client
```

`npm start` 启动客户端。开发页面在 `http://127.0.0.1:5173`，客户端在 `http://127.0.0.1:4317`。没有登录、注册、邀请码和助手安装。FastAPI 默认在 `8000`，只保存数据。

浏览器只打开客户端。开发时 Vite 把 `/api`、`/health` 和 `/local` 都转到客户端，由客户端把数据请求转给 FastAPI，不转发 Cookie。直接打开 `4317` 时，客户端托管已构建的页面。

## 数据

PostgreSQL 保存需求、版本、仓库登记、Workspace 定义、审查记录、通知渠道和挂载回执。没有用户表。AI 密钥只在客户端状态目录 `~/.cwm-client`（或 `CWM_CLIENT_HOME`）。旧 SQLite 文件留在磁盘上，不会自动导入。

挂载回执只记录 Workspace 是否在本机就绪或已移除，以及目录。回执不带用户。

## 页面与本机操作

浏览器打开后进入版本页。工作台、需求、版本、仓库和设置都有各自的页面。审查和归档仍可通过 `/api` 读写；通知在设置页里配置。

选择目录、克隆、创建 worktree、打开工具和读取 Agent 会话走 `/local`。FastAPI 对目录选择、启动工具、仓库克隆和 Workspace 物化返回 `409 LOCAL_EXECUTION_REQUIRED`。

## 安全

没有账号、Cookie 和 Bearer。能打开客户端或 API 的人都可以读写数据。客户端默认只监听 `127.0.0.1`。

仅在可信局域网或手机热点临时访问网页时，可通过 `npm start -- --lan`（或设置 `CWM_CLIENT_HOST=0.0.0.0`）将客户端监听到 `0.0.0.0`，开发服务器可通过 `npm run dev:web -- --host 0.0.0.0`（或 `VITE_HOST=0.0.0.0`）开放；同一局域网设备可使用 `http://<主机名>.local:4317`（或 `:5173`）固定访问，避免不同场地局域网 IP 变化。注意此时 `/local` 本机操作仍执行在运行客户端的宿主机上。

## 验证

```bash
npm run check
uv run --directory backend pytest
uv run --directory backend ruff check .
```

网页能打开、接口测试通过，不能代替在 macOS 和 Windows 上真实点选目录、克隆并打开工具。
