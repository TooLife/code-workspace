# Code Workspace Manager

面向 **macOS** 与 **Windows** 的 **AI Agent 驱动多仓研发工作台**——以自然语言对话为核心入口，串联需求管理、多仓 Git Worktree Workspace、版本排期、跨仓源码检索、冲突预警、本机 MCP 工具调用、外部 Coding Agent 上下文交接与全链路 X-Ray 透视。

![Platform](https://img.shields.io/badge/Platform-macOS%20%7C%20Windows-111827?style=flat-square)
![Backend](https://img.shields.io/badge/Backend-FastAPI%20%2B%20PostgreSQL%2017-0f766e?style=flat-square)
![Frontend](https://img.shields.io/badge/Frontend-React%2019%20%2B%20Vite-155eef?style=flat-square)
![Client](https://img.shields.io/badge/Local%20Client-Node.js%2022%2B%20%2B%20Fastify-334155?style=flat-square)
![Protocol](<https://img.shields.io/badge/Protocol-MCP%20(stdio%20%26%20HTTP)-6d28d9?style=flat-square>)

<p align="center">
  <img src="docs/images/01-chat-agent-xray.png" alt="Code Workspace Manager — AI Agent 对话、工具调用轨迹与全量 X-Ray 透视台" width="100%" />
</p>

> **核心定位与设备边界**
>
> - **本机**：始终指安装并运行客户端（`127.0.0.1:4317`）的电脑。选择目录、克隆仓库、创建分支与 Git worktree、启动 IDE / CLI Agent、读取本地 Agent 会话、运行本机 MCP 工具及 AI 推理均真实执行在本机。
> - **服务端机器**：运行 FastAPI（`8000`）与 PostgreSQL 17，仅持久化共享的需求、版本、仓库登记、Workspace 定义与对话历史；**无登录体系，AI 密钥与 MCP 凭证永不入库**。
> - **双平台一致**：正式支持 macOS 与 Windows（Linux 不属于当前正式支持范围），不再使用独立的 `cwm-assistant` 安装包或配对协议。
> - **研发闭环**：`源码前置分析（/impact-analysis）` → `多仓 Git Worktree 编排` → `CLI Agent 托管 / 桌面 IDE 交接（.cwm-handoff.md）` → `多仓 Diff 验收（/check）` → `跨需求冲突 & Staging 审查（/conflict-check · /staging-review）`。

---

## 目录

- [核心能力与真实界面一览](#核心能力与真实界面一览)
  - [1. AI Agent 对话、HITL 审批与 X-Ray 全量透视台](#1-ai-agent-对话hitl-审批与-x-ray-全量透视台)
  - [2. 9 个内置应用内 Skills 与 `/` 直调](#2-9-个内置应用内-skills-与--直调)
  - [3. 多仓 Workspace 工作台与外部 Coding Agent 交接](#3-多仓-workspace-工作台与外部-coding-agent-交接)
  - [4. 需求管理、前置研发分析与版本排期审查](#4-需求管理前置研发分析与版本排期审查)
  - [5. 仓库目录与业务模块分组模板](#5-仓库目录与业务模块分组模板)
  - [6. Agent Console 设置控制面](#6-agent-console-设置控制面)
- [系统架构](#系统架构)
- [运行要求](#运行要求)
- [安装与启动](#安装与启动)
- [本地开发与局域网访问](#本地开发与局域网访问)
- [Docker 部署](#docker-部署)
- [项目目录](#项目目录)
- [工程验证](#工程验证)
- [延伸文档](#延伸文档)

---

## 核心能力与真实界面一览

### 1. AI Agent 对话、HITL 审批与 X-Ray 全量透视台

打开工作台默认进入 `/chat`，以多标签流式对话串联全站查询与操作：

- **读写分级与 HITL 断点续跑**：只读查询（含本机 Git 状态、外部会话进度、只读 MCP / 非写入 SQL）自动直执；单步/多步写操作生成可编辑确认卡片或「任务执行计划」，依托 LangGraph 风格 `StateGraph` + 磁盘 `FileCheckpointer`，确认后经 `/local/agent/sessions/:id/resume` 自动从断点续跑。
- **工程化 Agent 基座**：统一 JSON Schema 参数前置校验、瞬态错误指数退避重试、跨轮语义死循环熔断、`Evaluator / Critic` 证据反思核验、自动会话 Compaction（`/compact`）、跨会话长期记忆与实时 `Context Usage` 占用报告。
- **Agent 全量透视台（X-Ray）**：本机飞行记录仪（`~/.cwm-client/agent-runs/`，默认保留 500 次运行）无截断记录主对话、全部 Skills、并发子代理与卡片执行轨迹，提供 **执行树（Tree）**、**交互式 SVG 流程图（Flow + Mermaid 导出）**、**逐轮 LLM 原始报文（Wire）**、**中文注释 JSON 事件流**、**护栏/预算/检查点/证据账本专席**与 **AI Agent 知识图谱**。

<p align="center">
  <img src="docs/images/03-xray-flowchart.png" alt="HITL 确认动作卡片与 Agent 全量透视台 SVG 流程图" width="100%" />
</p>

---

### 2. 9 个内置应用内 Skills 与 `/` 直调

在输入框键入 `/` 或点击 **Skills** 即可调出紧凑型应用内 Skills 菜单，支持 `@需求` / `@版本` / `@工作台` / `@仓库` 精准锚定与后台长任务持久化（SSE 断连不丢结果）；同时支持 `~/.cwm-client/skills/<id>/SKILL.md` 本机覆写与零代码声明式自定义 Isolated Skill。

<p align="center">
  <img src="docs/images/02-chat-skills-popover.png" alt="对话页应用内 Skills 快捷选择弹窗" width="100%" />
</p>

| Skill 指令           | 定位                     | 核心能力                                                                                                     |
| -------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `/code-search`       | 仓库代码检索与链路分析   | 基于本机已克隆仓库执行 `git grep`、静态契约识别（HTTP/RPC/MQ/DB）、多仓波次并发 Sub-Agent 追踪与证据坐标核验 |
| `/impact-analysis`   | 需求前置影响面分析       | 锚定多仓或全库发现受影响仓库、反向检漏上下游、输出源码坐标/歧义清单/验收项草案并自动落库注入交接简报         |
| `/requirement-draft` | 结合源码起草需求文档     | 先检索关联仓库真实源码，再结构化生成背景、目标、现状与预计方案、改动文件与验收标准并预填创建卡片             |
| `/think`             | 跨仓方案论证与决策计划   | 动手编码前只读核实多仓现状，产出决策完备的技术方案与实施计划                                                 |
| `/hunt`              | 跨仓根因排查与修复交接   | 结合多仓源码、Git 提交与只读库排查故障根因，支持一键生成 `.cwm-handoff.md` 修复交接卡片                      |
| `/check`             | Workspace 交付验收与审查 | 对照多仓真实 Git Diff、未提交改动、DDL/测试信号与需求验收项清单输出编号完成账本                              |
| `/conflict-check`    | 版本跨需求冲突预警       | 基于只读 `git diff` 与 `git merge-tree --write-tree` 预合并扫描并行分支文本冲突、文件重叠与并发 DDL 风险     |
| `/staging-review`    | Staging 内容与脚本审查   | 比对版本内各仓库分支是否进入 staging，识别多出提交与表结构/字段类型脚本变更                                  |
| `/repo-summary`      | 多语言仓库画像摘要       | 扫描仓库结构、实体/页面/接口边界与技术栈，生成并沉淀结构化业务画像与匹配词                                   |

---

### 3. 多仓 Workspace 工作台与外部 Coding Agent 交接

- **一键编排多仓工作区**：支持本地（真实克隆 + Git Worktree / Checkout + `.code-workspace`）与虚拟两种 Workspace，创建弹窗支持按业务模块模板一键选入主要仓库、批量设置目标分支与 Subpath。
- **外部 Coding Agent 闭环**：统一支持启动与读取 **Cursor Agent / CLI、Grok Build / CLI、Claude Code、Codex、VS Code、IntelliJ IDEA、OpenCode、Antigravity**（按本机真实安装状态自动把可用工具排在前面，未安装工具置灰禁用）；支持自动写入 `.cwm-handoff.md` 研发上下文交接简报、在当前电脑托管运行 CLI Agent（`stream-json` 实时叙事时间线 + `--resume` 续聊 + 多仓统一 Diff 验收）以及一键交接桌面 App。

<p align="center">
  <img src="docs/images/04-workspaces.png" alt="多仓 Workspace 工作台列表" width="100%" />
  <sub>工作台总览：本地 / 虚拟工作区筛选、需求与版本关联、挂载仓库标签与一键带入对话</sub>
</p>

<p align="center">
  <img src="docs/images/09-workspace-detail-cli.png" alt="Workspace 详情页托管 CLI Agent 运行与多仓统一 Git Diff 验收" width="100%" />
  <sub>Workspace 详情与 CLI Agent 托管：结构化工具时间线、本轮结论、多仓统一 Diff 验收、需求验收项对照、`--resume` 多轮续聊与一键交接桌面 App</sub>
</p>

---

### 4. 需求管理、前置研发分析与版本排期审查

- **需求总览与前置研发分析**：支持「全部 / 待排期 / 已排期 / 待建 Workspace / 临时编号」分段筛选与验收项进度透出；需求详情内置**研发前置分析与碰撞预警**面板，支持锚定多仓深挖与反向检漏疑似漏仓、实时检测同仓活跃需求代码重叠、输出待澄清歧义清单（一键复制发产品确认）、一键采纳验收项草案，并将实读代码坐标与开发顺序自动沉淀落库并注入 `.cwm-handoff.md`。
- **版本排期与发布闸门**：按发布日期聚合需求与多仓分支，支持版本号自动顺延与归档冻结，卡片直达 `/staging-review` 与 `/conflict-check`，并支持企业微信 / 飞书群机器人通知与过期/重复发送防呆确认。

<table>
  <tr>
    <td width="50%">
      <img src="docs/images/05-requirements.png" alt="需求管理与排期总览" />
      <p align="center"><sub>需求管理：验收进度、挂载仓库、行内排期与一键带入对话</sub></p>
    </td>
    <td width="50%">
      <img src="docs/images/06-versions.png" alt="发布版本排期与审查总览" />
      <p align="center"><sub>版本总览：版本号、倒计时、审查状态与 /staging-review / /conflict-check 快捷入口</sub></p>
    </td>
  </tr>
</table>

<p align="center">
  <img src="docs/images/10-requirement-predev.png" alt="需求详情研发前置分析与同仓活跃需求碰撞预警" width="100%" />
  <sub>需求前置研发分析：同仓并行需求碰撞预警、疑似漏仓提示、歧义待澄清清单、可一键采纳的验收项草案与实读代码入口坐标</sub>
</p>

---

### 5. 仓库目录与业务模块分组模板

支持登记 HTTPS / SSH 仓库（拒绝含密码/令牌地址）、自定义基线分支与 Subpath，并通过**业务模块分组模板**区分主要/辅助仓库，在创建 Workspace、AI 对话与影响面分析中一键带出完整模块仓库集。

<p align="center">
  <img src="docs/images/07-repositories.png" alt="仓库目录与业务模块分组模板" width="100%" />
</p>

---

### 6. Agent Console 设置控制面

采用单屏三分组（**AGENT 能力 / 本机环境 / 协作与系统**）控制面架构：

- **AI 与多模型分级路由**：通过 `GET /local/ai/models` 自动拉取主网关 `/v1/models` 全部模型，直接按 `chat` / `coordinator` / `worker` / `compact` 4 类角色免重复填密钥分派模型，也支持新增独立网关 Profile。
- **本机 MCP Client**：支持 `stdio` 与 `Streamable HTTP` 端点挂载和实时探测；数据库 SQL 工具经词法剥离注释与字面量后，**仅 `INSERT` / `UPDATE` / `DELETE` / `ALTER` / `DROP` 需确认，其余查询一律自动执行**。
- **Agent Tools & Skills 统一管理**：集中检视 39 个内置工具（含参数 JSON Schema 与单工具本机启停）以及全部内置/自定义 Skills（启停、覆写、零代码新建）。

<p align="center">
  <img src="docs/images/08-settings-console.png" alt="设置页 Agent Console 控制面（AI 与多模型分级路由）" width="100%" />
</p>

---

## 系统架构

```mermaid
flowchart LR
    subgraph Host["用户本机（macOS / Windows）"]
        Browser["浏览器 Web SPA\n(React 19 + Vite)"]
        Client["本机客户端进程 :4317\n(Node.js 22+ / Fastify)"]
        LocalFS["本机状态与资产\n~/.cwm-client/\n(密钥 / MCP / X-Ray / Checkpoints)"]
        LocalTools["本机执行能力\nGit Worktree / IDE / CLI Agent\nSQLite 会话 / 本机 MCP"]
        Browser -->|"HTTP / SSE\n/local/* · /api/*"| Client
        Client --> LocalFS
        Client --> LocalTools
    end

    subgraph Server["服务端机器（本机或 Docker 容器）"]
        API["FastAPI 服务 :8000\n(无登录持久化 API)"]
        PG["PostgreSQL 17\n(需求 / 版本 / 仓库 / Workspace / 对话)"]
        API --> PG
    end

    LLM["外部 AI 网关\n(OpenAI 兼容 API)"]

    Client -->|"/api/* 反向代理"| API
    Client -->|"直连推理（密钥不离本机）"| LLM
```

- 浏览器只访问客户端地址 `http://127.0.0.1:4317`（开发态 Vite 在 `5173` 将 `/api`、`/health`、`/local` 统一代理给客户端）。
- 客户端只把 `/api` 与 `/health` 转发到 FastAPI；FastAPI 对目录选择、仓库克隆、Workspace 物化、启动工具与 Agent 推理直调返回 `409 LOCAL_EXECUTION_REQUIRED`。

---

## 运行要求

- **服务端**：Python 3.12+、PostgreSQL 17、[`uv`](https://docs.astral.sh/uv/)
- **本机客户端与页面**：Node.js 22.12+（使用内置 `node:sqlite`）、Git 2.38+（Windows 使用 Git for Windows）
- **可选本机工具**：VS Code、Cursor、Grok Build、IntelliJ IDEA、Claude Code、Codex、OpenCode、Antigravity，以及本机 stdio MCP 运行时（如 `uvx` / `npx`）；工具命令与 AI 密钥保存在客户端本机状态目录中，可在设置页修改。

---

## 安装与启动

首次安装依赖：

```bash
npm install
npm run build
```

从根目录 `Makefile` 启动完整服务：

```bash
make infra-up      # 启动本地开发 PostgreSQL（docker-compose.dev.yml）
make migrate       # 执行 Alembic 建表与迁移
make dev-api       # 启动 FastAPI（默认 http://127.0.0.1:8000）
make dev-client    # 启动本机客户端（tsx watch 热重载，默认 http://127.0.0.1:4317）
```

启动后浏览器打开 `http://127.0.0.1:4317` 即可使用（生产/常规客户端启动可使用 `npm start`，不开启文件监听）。

---

## 本地开发与局域网访问

前端页面热更新开发模式：

```bash
make infra-up
make migrate
make dev-api
make dev-web       # Vite 开发服务器（http://127.0.0.1:5173）
make dev-client    # 本机客户端（tsx watch 热重载，http://127.0.0.1:4317）
```

开发页面位于 `http://127.0.0.1:5173`，Vite 会将 `/api`、`/health` 和 `/local` 自动代理到本机客户端 `4317`，再由客户端转发持久化数据请求到 FastAPI `8000`。

**可信局域网临时访问（支持 mDNS 固定域名）**：

```bash
npm start -- --lan                    # 常规托管模式开放局域网（或 CWM_CLIENT_HOST=0.0.0.0）
npm run dev:client -- --lan           # 客户端开发热重启模式开放局域网
npm run dev:web -- --host 0.0.0.0     # Vite 开发服务器开放局域网（或 VITE_HOST=0.0.0.0）
```

同一局域网设备可通过 `http://<主机名>.local:4317` 访问（注意所有 `/local` 本机能力依然执行在运行客户端的宿主机上）。

---

## Docker 部署

容器里**只运行 FastAPI 与 PostgreSQL**；仓库克隆、目录选择、打开工具、MCP 与 Agent 会话留在宿主机客户端执行。

### 镜像

CI 在 `main` 分支校验通过后构建多架构镜像并推送到 `ghcr.io/toolife/code-workspace`：

| 标签             | 含义                             |
| ---------------- | -------------------------------- |
| `latest`         | 最新的 `main` 构建，日常更新用   |
| `commit-<短sha>` | 对应某次提交，用于固定版本与回滚 |

镜像基于 `python:3.12-slim`，仅包含 FastAPI。私有包拉取前需登录（PAT 需 `read:packages`）：

```bash
echo "$GITHUB_TOKEN" | docker login ghcr.io -u <你的GitHub用户名> --password-stdin
```

### 启动与编排文件

| 文件                              | 用途                                               |
| --------------------------------- | -------------------------------------------------- |
| `deploy/docker-compose.yml`       | 日常部署：`image` + `pull_policy: always`，不构建  |
| `deploy/docker-compose.build.yml` | 本地代码构建覆盖：使用 `:local` 标签并启用 `build` |
| `deploy/docker-compose.dev.yml`   | 本地开发用 PostgreSQL（`make infra-up`）           |

```bash
# 日常部署（拉取预构建镜像）
docker compose -f deploy/docker-compose.yml up -d
docker compose -f deploy/docker-compose.yml logs -f api

# 本地改代码后构建运行
docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.build.yml up -d --build
```

容器启动后按需执行数据库迁移（镜像启动不会自动改表）：

```bash
make migrate
# 或：cd backend && uv run alembic upgrade head
```

宿主机运行本机客户端指向容器 API（默认 `http://127.0.0.1:8000`，远程服务端可设 `CWM_API_ORIGIN`）：

```bash
CWM_API_ORIGIN=http://<服务端地址>:8000 npm start
```

### 环境变量

| 变量               | 默认值                                                      | 作用                             |
| ------------------ | ----------------------------------------------------------- | -------------------------------- |
| `CWM_IMAGE_TAG`    | `latest`                                                    | 运行的后端镜像标签               |
| `CWM_BIND_ADDRESS` | `127.0.0.1`                                                 | API 端口的宿主绑定地址           |
| `CWM_PORT`         | `8000`                                                      | API 宿主端口                     |
| `POSTGRES_DSN`     | `postgresql+asyncpg://postgres:postgres@127.0.0.1:5433/cwm` | 本地开发数据库连接串             |
| `CWM_API_ORIGIN`   | `http://127.0.0.1:8000`                                     | 客户端转发 `/api` 的目标后端地址 |
| `CWM_CLIENT_PORT`  | `4317`                                                      | 本机客户端监听端口               |
| `CWM_CLIENT_HOST`  | `127.0.0.1`                                                 | 本机客户端监听地址               |

Compose 内 API 使用容器网络 `postgres:5432`，不暴露数据库端口到宿主；数据持久化在命名卷 `cwm-postgres`，旧 `workbench.sqlite` 不会被自动导入。

### 更新、回滚与健康检查

```bash
# 更新到最新镜像（保留卷数据）
docker compose -f deploy/docker-compose.yml pull
docker compose -f deploy/docker-compose.yml up -d
docker compose -f deploy/docker-compose.yml ps

# 固定版本或回滚（重构前基线在标签 rollback/r0-pre-refactor）
CWM_IMAGE_TAG=commit-abc1234 docker compose -f deploy/docker-compose.yml up -d

# 健康检查（期望返回 {"status":"ok"}）
curl -s http://127.0.0.1:8000/health
```

---

## 项目目录

```text
backend/                         FastAPI 持久化服务、Alembic 迁移与 pytest 测试（内存 SQLite）
  app/
    main.py                      FastAPI 入口装配
    api/                         HTTP 路由注册
    modules/                     chats / requirements / workspaces / releases / repositories / reviews / notifications / archive / settings
    infra/db/                    数据库引擎、会话与基类
frontend/
  src/                           React 19 Web 工作台页面、设计令牌（design-system/）与共享组件
    pages/                       chat（含 X-Ray 透视台）/ workbench / requirements / versions / repositories / settings
  client/                        Node.js 本机客户端（页面托管、/api 反代、/local 执行与 AI Agent 内核）
    main.ts / listen-config.ts   客户端入口（默认 127.0.0.1:4317，支持 --lan / CWM_CLIENT_HOST）
    server.ts                    Fastify 装配、静态页面托管、/local 与 /api 反代
    agent-routes.ts              AI 对话 SSE、Checkpointer /resume 续跑、工具目录与动作卡片执行
    mcp-routes.ts                本机 MCP 管理路由与 SQL 语句级审批适配
    local-routes.ts              目录选择、Git、工具启动、Agent 会话、网关模型拉取与本机配置
    skills/                      9 个内置应用内 Skills（SKILL.md + TS 执行器）与声明式自定义 Skill 引擎
    runtime/                     纯本机运行时（ai / mcp / code-search / git / workspaces / tools / agent-sessions / reviews / platform）
  tests/                         web（Vitest）/ client（Node test）/ runtime（Node test）全量测试
  scripts/                       色值令牌检查（lint-tokens）与模块边界检查（check-structure）
deploy/                          Dockerfile 与各环境 Docker Compose 编排文件
docs/                            产品文档、功能清单、架构说明与 README 真实截图（docs/images/）
```

---

## 工程验证

```bash
# 前端与客户端完整门禁（格式化校验 + 模块边界 + 设计令牌 + 双端类型检查 + 构建 + 全量单测）
npm run check

# 单项命令
npm run format            # Prettier 格式化
npm run format:check      # 检查格式
npm run structure:check   # 检查模块边界、循环依赖与入口大小
npm run lint:tokens       # 检查色值双源与零硬编码规范
npm run typecheck         # 分别检查浏览器与本机客户端 TypeScript 类型
npm run build             # 构建前端静态产物
npm test                  # 运行 web / client / runtime 测试

# 后端验证
uv run --directory backend pytest
uv run --directory backend ruff check .
```

### 已知限制与安全边界

- 无账号登录与多租户鉴权，能访问客户端或 API 的用户均可读写共享业务数据；客户端默认仅绑定 `127.0.0.1`。
- AI 密钥、MCP 敏感 Env/Header、X-Ray 透视档案与 Checkpointer 检查点仅保存在当前电脑客户端目录（`~/.cwm-client/`），不写入 PostgreSQL。
- 自动化测试与单平台验证不能替代 macOS 与 Windows 的跨平台实机浏览器验收。

---

## 延伸文档

- [功能清单](docs/功能清单.md) — 全站模块能力与最新交付状态
- [项目结构与代码规范](docs/project-structure.md) — 目录边界、依赖规则与格式门禁
- [Web 工作台说明](docs/web-workbench.md) — 启动参数、局域网访问、数据落点与安全边界
- [Docker 部署说明](docs/docker-deployment.md) — 容器运行、迁移与验证细则
- [发布与更新流程](docs/release-pipeline.md) — 从提交到多架构镜像发布的 CI/CD 链路
- [工作台关系数据](docs/workbench-database-relations.md) — 数据库实体关系模型
- [Agent 工程踩坑录](docs/agent-pitfalls.md) — AI Agent 与长任务工程实践复盘
