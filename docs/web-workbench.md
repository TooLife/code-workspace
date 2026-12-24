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

## 数据与团队共享

PostgreSQL 保存需求、版本、仓库登记、Workspace 定义、审查记录、通知渠道、成员花名册（`members`）和挂载回执。无重型登录/注册/密码体系；AI 密钥、本机目录与团队口令只留在客户端状态目录 `~/.cwm-client`（或 `CWM_CLIENT_HOME`）。

局域网多人共享同一套 FastAPI + PostgreSQL 时（通过单进程客户端内「设置 → 团队与共享」热开关按需开启，无需启动额外客户端进程）：

- **默认单机模式（开关关闭）**：新装或旧版升级默认处于单机模式，不会自动弹出 `/config-user` 引导，也不会显示协作收件箱、成员筛选、流水线联动、公共群 `@` 渠道与合入 `test` 按钮，保持 100% 纯单机体验。客户端始终只运行单个进程（默认 `:4317`），关闭团队协作时会立即回退默认后端、停用成员与口令请求头、释放后台部署轮询器，并保留已填写的配置字段以便随时一键重开。
- **开启团队协作模式后**：在「设置 → 团队与共享」打开开关（或在对话输入 `/config-user`、点击侧边栏左下角身份芯片）即可实时热解锁团队协作，配置成员标识、显示名、别名、IM 账号与共享服务端地址（即时生效，无需重启），客户端请求自动附带 `X-CWM-Member` 与本机唯一 `X-CWM-Device-Id`。
- 对话支持输入 `/team-sync` 毫秒级生成团队态势与跨人同仓碰撞简报（无需 AI 密钥），支持 `@成员`（含中文别名）检索与快捷指令，主 Agent 自动感知当前本机成员身份。
- 需求、版本、仓库与 Workspace 团队共享并支持按负责人筛选、跨人同仓碰撞预警与同事 Workspace 本机一键挂载；对话历史与图片附件严格按 `owner` 隐私隔离；挂载回执按 `device_id` 隔离，不同电脑互不串台。
- 共享服务端直接暴露只读 Streamable HTTP `/mcp` 端点（8 个聚合只读工具，含 `list_agent_handoffs` 与 `list_deploy_watches`，全部声明 `readOnlyHint: true`），全员外部 AI 工具（Cursor / Claude Code / Antigravity）统一挂载该地址即可查询任意成员需求、版本排期、跨人交付与部署状态。
- 团队多 Agent 协作闭环：通过 `/inbox` 协作收件箱与 `/handoff` 实现结构化 Agent-to-Agent 交付（签收后自动注入上游契约与 Wiki 到本机 `.cwm-handoff.md`）；通过「设置 → 通知配置 → 团队协作与部署提醒」与成员 IM 账号实现企业微信/飞书原生 `@` 提醒；通过「设置 → 流水线联动」（本机 CI/CD & ArgoCD MCP 自适应轮询）与后端标准 Webhook（`POST /webhooks/deploy/{gitlab|github|argocd|generic}`，可选 `CWM_WEBHOOK_TOKEN`）实现合入 `test` 后的构建部署追踪与自动交付解锁。
- 存量单机个人库可通过 `uv run --directory backend python scripts/merge_instance.py --source-dsn ... --target-dsn ... --owner jason [--dry-run]` 按成员归属幂等合入共享库。

## 安全

无账号登录、Cookie 或会话鉴权；局域网团队共享时可选在服务端配置 `CWM_TEAM_TOKEN`（校验 `/api/*` 读写，`/health` 保持放行）与 `CWM_MCP_TOKEN`（校验 `/mcp` 只读访问），未配置时保持局域网免口令直通。客户端默认只监听 `127.0.0.1`。

仅在可信局域网或手机热点临时访问网页时，可通过 `npm start -- --lan`（或设置 `CWM_CLIENT_HOST=0.0.0.0`）将客户端监听到 `0.0.0.0`，开发服务器可通过 `npm run dev:web -- --host 0.0.0.0`（或 `VITE_HOST=0.0.0.0`）开放；同一局域网设备可使用 `http://<主机名>.local:4317`（或 `:5173`）固定访问，避免不同场地局域网 IP 变化。注意此时 `/local` 本机操作仍执行在运行客户端的宿主机上。

## 验证

```bash
npm run check
uv run --directory backend pytest
uv run --directory backend ruff check .
```

网页能打开、接口测试通过，不能代替在 macOS 和 Windows 上真实点选目录、克隆并打开工具。
