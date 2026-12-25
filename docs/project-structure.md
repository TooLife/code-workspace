# 项目结构与代码规范

本项目按功能清单组织代码，顶层代码目录仅保留 `backend/`（服务端机器）与 `frontend/`（用户本机），部署编排统一收口在 `deploy/`，文档保留在 `docs/`。

产品正式支持 macOS 和 Windows，统一通过浏览器使用。“本机”始终指当前浏览器所在电脑，“服务端机器”指运行 API、数据库和后台任务的电脑。模块划分不改变这一设备边界，本机能力必须在两个系统分别完成真实执行验收。

## 目录职责

```text
backend/
  app/
    main.py                        FastAPI 装配（/api 与只读 /mcp）
    api/                           HTTP 路由与轻量成员/设备请求上下文（context.py）
    modules/<module>/              模型、schema、持久化服务（含 members 与只读 mcp）
    infra/db/                      引擎、会话与迁移模型
  scripts/                         一次性运维工具（如 merge_instance.py 存量合库脚本）
  alembic/                         数据库迁移脚本
  tests/                           FastAPI 持久化测试（内存 SQLite）
  pyproject.toml / uv.lock         Python 依赖与工具链配置

deploy/
  Dockerfile                       Python FastAPI 服务端镜像构建文件
  docker-compose.yml               生产/日常部署（api + postgres）
  docker-compose.build.yml         本地构建覆盖配置
  docker-compose.dev.yml           本地开发用 PostgreSQL 编排（make infra-up）

frontend/
  src/
    App.tsx                        SPA 路由装配
    pages/                         工作台、对话、需求、版本、仓库、设置页面
    components/                    跨页面复用 UI 组件
    api/                           无登录 HTTP / SSE 客户端与 Query Hooks
    layouts/                       应用外壳与可折叠侧边导航
    lib/                           浏览器侧纯业务工具（如推送计划渲染）
    design-system/                 设计令牌与主题，页面不得另写色值
    styles/                        全局样式入口
  client/
    main.ts                        本机客户端入口，默认 127.0.0.1:4317
    launcher.mjs                   跨平台零依赖托管启动器（承接 exit 75 原地重启与 exit 76 离线更新）
    listen-config.ts               客户端监听地址解析、mDNS 域名与启动提示格式化
    server.ts                      页面托管、/local、/api 反代装配
    api-client.ts                  动态共享服务端地址与成员/设备请求头统一注入
    proxy.ts                       /api 反向代理到后端 FastAPI（自动附加成员/设备头）
    team-routes.ts                 /local/team 团队连接身份配置与 /mcp 连通探测接口
    local-routes.ts                目录选择、Git、工具启动、Agent 会话、本机审查接口
    workspace-artifact-routes.ts   /local/workspaces/:id/artifacts* 5 类产出聚合、白名单读文/媒体、Pin 与按 Plan 派发接口
    orchestration-routes.ts        /local/workspaces/:id/orchestrations*、SSE 进度流、Decision Gate 与本机回环 MCP 对讲机接口
    update-routes.ts               /local/update/* 系统自更新检测、变更透视、安装与配置接口
    agent-routes.ts                AI 对话 SSE、/stream 重连、/cancel 取消、/skill 直调与确认动作执行接口
    agent-turn-runner.ts           本机进程内对话回合管理器（执行与 SSE 解耦、快照重连、显式取消与并发占位）
    agent-tools.ts                 Agent 查询/提议工具定义
    state.ts                       本机路径、挂载记录与 AI 密钥状态文件
    skills/                        应用内 Skills 包（声明式 SKILL.md + 确定性 TS 护栏）
      types.ts / frontmatter.ts    Skill Manifest 契约与 YAML Frontmatter 强校验
      registry.ts / runner.ts      内置与本机覆盖发现、渐进式索引与后台长任务 Job 执行器
      skill-routes.ts              /local/skills 与 /local/skill-runs/:jobId 接口
      shared-tools/                review-tools.ts、repo-fs-tools.ts、code-search-tools.ts、target-resolver.ts、loop-helpers.ts
      defaults.ts                  默认停用内置 Skill 列表
      builtin/                     code-search / staging-review / repo-summary / impact-analysis / requirement-draft / think / upgrade
    runtime/                       底层本机运行时（无 UI / Skills / 路由依赖）
      contracts.ts                 本机运行时数据类型契约
      agent-sessions/              本机会话发现、解析和 SQLite 适配
      ai/                          薄 AI 内核（llm-client、agent-loop、chat-agent、context-usage、trace）
      code-search/                 跨平台本机仓库检索（git grep、契约提取、行切片、证据账本）
      git/                         Git 子进程调用、提交查询、分支合并与多仓只读 Diff（diff.ts）
      orchestration/               主/子 Agent 血缘编排调度器、同仓写锁、Decision Gate 与回环 MCP 对讲机
      worker-agents/               ACP-First 统一 Worker Agent 驱动基座（JSON-RPC stdio、ACP/Stream-JSON/App 交接与四引擎 Driver）
      platform/                    跨系统路径、目录选择、URI 打开与文件管理器定位（reveal.ts）
      repositories/                仓库克隆与目录格式读写
      reviews/                     本机版本快照、提交详情与脚本变更识别
      settings/                    工作台启动设置格式
      tools/                       工具发现、进程启动和平台适配
      updater/                     GitHub Releases 检查、Alembic 表结构变更透视、Git 原地更新与回滚、离线无锁 Worker 与同机后端协同
      workspace-artifacts/         5 类统一产出物聚合引擎、Plan-vs-Diff 对照与 cw-<slug>/.cwm/ 安全读写
      workspaces/                  Workspace 创建、编辑、删除、索引和路径识别
      index.ts                     Runtime 统一导出入口
  tests/
    web/                           Vitest + Testing Library 页面与组件测试
    client/                        Node 本机客户端接口、Agent 与状态测试
    runtime/                       Node 底层 Git / 会话 / 审查 / 跨平台运行时测试
  scripts/
    lint-tokens.mjs                色值双源与边界门禁
    check-structure.mjs            模块边界、运行时循环依赖和入口大小检查
  tsconfig.json                    浏览器侧 TS 配置（DOM）
  tsconfig.client.json             本机客户端 TS 配置（Node）
```

## 功能清单与代码对应

当前启动路径的页面在 `frontend/src/pages/`，持久化在 `backend/app/modules/`，本机执行在 `frontend/client/`。没有登录、邀请码和 `cwm-assistant` 助手协议。

| 文档模块   | 功能 ID             | 当前代码                                                                                                             |
| ---------- | ------------------- | -------------------------------------------------------------------------------------------------------------------- |
| 账号与访问 | F-001～F-005        | 已去掉，不建用户表                                                                                                   |
| 仓库管理   | F-006～F-011        | `frontend/src/pages/repositories/`、`backend/app/modules/repositories/`、`frontend/client/`                          |
| Workspace  | F-012～F-022        | `frontend/src/pages/workbench/`、`backend/app/modules/workspaces/`、`frontend/client/runtime/workspaces/`            |
| 工具启动   | F-023～F-028        | `frontend/client/local-routes.ts` 与 `frontend/client/runtime/tools/`                                                |
| Agent 会话 | F-029～F-031        | `frontend/client/local-routes.ts` 与 `frontend/client/runtime/agent-sessions/`                                       |
| 需求管理   | F-032～F-037        | `frontend/src/pages/requirements/` 与 `backend/app/modules/requirements/`                                            |
| 版本排期   | F-038～F-043        | `frontend/src/pages/versions/` 与 `backend/app/modules/releases/`                                                    |
| 版本审查   | F-044～F-047        | `frontend/client/skills/builtin/staging-review/`、`frontend/client/runtime/reviews/`、`backend/app/modules/reviews/` |
| 提交记录   | F-048               | `frontend/client/runtime/git/`                                                                                       |
| 通知       | F-050～F-052        | `backend/app/modules/notifications/`；密钥只在响应里显示是否已设置                                                   |
| 归档       | F-053～F-054        | `backend/app/modules/archive/`、`frontend/src/pages/versions/`                                                       |
| 设置与运行 | F-055～F-058、F-061 | `frontend/client/state.ts` 与 `frontend/client/runtime/platform/`                                                    |
| AI 对话    | Agent 协作          | `frontend/src/pages/chat/`、`frontend/client/agent-routes.ts`、`frontend/client/agent-tools.ts`                      |
| 工程验证   | F-062               | `frontend/tests/`、`backend/tests/`、`frontend/scripts/`、`.github/workflows/workbench.yml`                          |

不创建没有实际用途的页面或空目录。需求与 Workspace 的关联放在需求模块。

## 依赖与拆分规则

```text
浏览器页面（frontend/src）：路由 → pages → components / lib → api →（HTTP/SSE）→ 本机客户端
本机客户端（frontend/client）：server.ts → local-routes / agent-routes / proxy → runtime
后端服务（backend/app）：main.py → api → modules → infra/db
```

- `frontend/src/App.tsx` 只声明路由，`frontend/client/server.ts` 只装配服务；两者限制在 180 行以内。
- **静态边界硬门禁**（由 `frontend/scripts/check-structure.mjs` 强制检查）：
  - `frontend/src/` 禁止导入 `frontend/client/`（浏览器代码不得耦合 Node 运行时）；
  - `frontend/client/` 禁止导入 `frontend/src/`（本机服务不得反向依赖 React UI）；
  - `frontend/client/runtime/` 禁止导入上层路由与装配文件（`local-routes.ts`、`agent-routes.ts`、`server.ts` 等）。
- 不允许运行时循环导入；类型使用 `import type`，避免产生多余运行时依赖。
- 页面、弹窗与独立业务操作按职责拆成文件。跨功能组合使用明确导入。
- 后端路由放在 `backend/app/api/`，领域逻辑放在 `backend/app/modules/`。请求通过依赖取得数据库会话，不在模块加载时缓存连接或本机工作目录。
- 新增能力先确定所属功能模块，再创建文件；不把业务逻辑重新塞回入口或公共工具文件。
- 页面只请求客户端。客户端执行本机 Git 与工具，并把 `/api` 转到 FastAPI。FastAPI 拒绝目录选择、克隆和启动工具（返回 `409 LOCAL_EXECUTION_REQUIRED`）。
- 持久化不保存用户、会话或 AI 密钥。AI 密钥只留在客户端状态目录。
- 没有全局 `cwm-assistant` 包，也没有 `46322` 配对协议。
- API 或自动化测试通过不等于 Windows、macOS 浏览器全流程已验收。

## 格式与检查

采用项目锁定版本的 Prettier，配置见 `.prettierrc.json`。统一 2 空格缩进、LF 换行、分号和双引号，目标行宽为 100。JSX、对象、控制流和 CSS 展开排版；禁止手工压成整段单行。长 URL、正则和不可拆的字符串可能超过行宽，不能为了行宽改变字符串的含义。

`.editorconfig` 统一编辑器基础格式。TypeScript 分别在 `frontend/tsconfig.json`（浏览器 DOM）和 `frontend/tsconfig.client.json`（Node 客户端）下开启严格模式、未使用变量与参数检查。
CI 在 macOS、Windows、Linux 上运行格式、结构、令牌、类型、构建和测试检查。Linux 检查属于补充工程验证，不代表正式产品支持范围。

```bash
npm run format          # 格式化源码、测试、配置和文档
npm run format:check    # 只检查格式
npm run structure:check # 检查模块边界、循环依赖和入口大小
npm run lint:tokens     # 检查色值双源与跨层引用
npm run typecheck       # 分别检查浏览器与本机客户端类型
npm run build           # 构建前端静态产物
npm test                # 运行 web / client / runtime 全量测试
npm run check           # 按以上顺序执行全部检查（不改写格式）
```

后端测试在 `backend/tests/`，使用内存 SQLite，不读取开发者的 PostgreSQL 或本机客户端状态。临时目录由测试负责清理。
源码结构断言允许格式空白变化，不应依赖组件挤在一行的写法。
