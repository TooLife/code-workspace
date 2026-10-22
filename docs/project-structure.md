# 项目结构与代码规范

本项目按功能清单中的 61 项能力组织代码，共 15 个功能模块。功能 ID 沿用原清单，
已移除的 F-049「模型 API」不再占用模块目录。

产品正式支持 macOS 和 Windows，统一通过浏览器使用。“本机”始终指当前浏览器所在电脑，“服务端机器”指运行 API、数据库和后台任务的电脑。模块划分不改变这一设备边界，本机能力必须在两个系统分别完成真实执行验收。

## 目录职责

```text
apps/
  web/src/
    main.tsx                 React 启动、登录状态和 QueryClient
    App.tsx                  页面路由
    app/                     应用外壳、导航样式
    features/<module>/       功能页面、弹窗、模块内数据类型和样式
    shared/
      api/                   HTTP 客户端及登录会话处理
      hooks/                 通用查询与工作台根目录 Hook
      lib/                   路径、浏览器平台判断
      ui/                    图标、搜索框、路径选择、错误及 Toast
      styles/                基础样式、共享布局和兼容样式
      types.ts               页面之间共享的数据类型
    styles.css               样式导入顺序
  app-server/src/
    main.ts                  命令行、监听和进程关闭
    server.ts                服务装配、访问校验和模块注册
    server-options.ts        服务构建参数
    modules/<module>/        模块路由、查询、校验和业务服务
    infrastructure/          数据库、迁移、配置、凭证和工作台上下文
    shared/                  JSON 和时间辅助函数
  assistant/src/
    main.ts                  npm CLI 入口
    cli.ts、autostart.ts      生命周期和用户级自启动
    server.ts、routes.ts      loopback 协议、鉴权和本机能力
    jobs.ts、state.ts         串行写任务、原子状态及恢复
    *-routes.ts、*-route.ts   导入、移除、审查、查询等业务入口
packages/
  contracts/src/             跨层数据契约
  core/src/                  不依赖 UI、数据库的业务规则
  runtime/src/
    assistant/               授权签名与验证
    agent-sessions/           本机会话发现、解析和 SQLite 适配
    reviews/                 本机版本审查与报告生成
    git/                     Git 子进程调用与提交查询
    platform/                跨系统路径、目录选择与 URI 打开
    repositories/            旧仓库目录格式读写
    settings/                工作台启动设置格式
    tools/                   工具发现、进程启动和平台适配
    workspaces/              Workspace 创建、索引和路径识别
    index.ts                 对外导出入口
test/
  helpers/server.mjs         使用临时设置文件的测试服务
  *.test.mjs                 按功能命名的回归测试
scripts/check-structure.mjs  模块边界、运行时循环依赖和入口大小检查
```

## 功能清单与代码对应

以下前端目录相对于 `apps/web/src/features/`，后端目录相对于
`apps/app-server/src/modules/`。

| 文档模块   | 功能 ID             | 前端                         | 后端 / 运行时                                                  |
| ---------- | ------------------- | ---------------------------- | -------------------------------------------------------------- |
| 账号与访问 | F-001～F-005        | `accounts/`、`app/Shell.tsx` | `accounts/`；设置隔离由 `settings/` 配合                       |
| 仓库管理   | F-006～F-011        | `repositories/`              | `repositories/`                                                |
| Workspace  | F-012～F-022        | `workspaces/`                | `workspaces/`；`runtime/workspaces/`                           |
| 工具启动   | F-023～F-028        | `tools/`                     | `tools/`；`runtime/tools/`                                     |
| Agent 会话 | F-029～F-031        | `agent-sessions/`            | `agent-sessions/`，各工具解析在 `providers/`                   |
| 需求管理   | F-032～F-037        | `requirements/`              | `requirements/`                                                |
| 版本排期   | F-038～F-043        | `releases/`                  | `releases/`                                                    |
| 版本审查   | F-044～F-047        | `reviews/`                   | `reviews/`；`core/` 中的审查规则                               |
| 提交记录   | F-048               | `commits/`                   | `commits/`                                                     |
| 系统凭证   | F-050               | 由通知设置页使用             | `infrastructure/credential-store.ts`                           |
| 通知       | F-051～F-052        | `notifications/`             | `notifications/`                                               |
| 归档       | F-053～F-054        | `archive/`                   | `archive/`                                                     |
| 设置与运行 | F-055～F-058、F-061 | `settings/`                  | `settings/`、`infrastructure/`、启动入口及 `runtime/platform/` |
| 后台任务   | F-059～F-060        | `jobs/`                      | `jobs/`                                                        |
| 工程验证   | F-062               | —                            | `test/`、`scripts/`、`.github/workflows/workbench.yml`         |

系统凭证、工程验证属于基础设施，不创建没有实际用途的前端页面或空目录。
需求与 Workspace 关联流程放在 `requirements/`，可组合 Workspace 和仓库模块的组件。
`shared/ui/notifications.tsx` 负责应用内 Toast，业务通知模块负责群机器人配置和报告发送。

## 依赖与拆分规则

```text
页面路由 → 功能页面 → 功能组件 / shared → HTTP 客户端
服务装配 → 模块路由 → 查询、校验和服务 → infrastructure / packages
packages → 数据契约与运行时依赖
```

- `App.tsx` 只声明路由，`server.ts` 只装配服务；两者限制在 180 行以内。
- 前端公共代码不得反向依赖 `features/`，`packages/` 不得依赖 `apps/`。
- 不允许运行时循环导入；类型使用 `import type`，避免产生多余运行时依赖。
- 页面、弹窗与独立业务操作按职责拆成文件。跨功能组合使用明确导入。
- 后端 `routes.ts` 注册接口；复杂模块可继续拆分 `crud-routes.ts`、
  `import-routes.ts`、`workspaces-routes.ts` 等职责明确的文件。
- 工作台会热切换，路由处理时从 `contexts.current()` 或 `contexts.forWrite()` 取上下文，
  不在模块加载时缓存数据库或工作台根目录。
- 新增能力先确定所属功能模块，再创建文件；不把业务逻辑重新塞回入口或公共工具文件。
- `features/assistant/` 提供统一连接、引导、设备恢复与传输路由。各业务页面不能自行回退到中心执行本机操作。
- `modules/assistant/` 持有共享定义、设备绑定、签名授权和执行摘要；中心服务必须连接持久数据存储，不读取浏览器电脑的绝对路径。
- 助手复用 `packages/runtime/`，不导入中心服务业务路由。共享定义先写库，本机创建再执行，稳定 ID 不由目录派生。
- 创建、编辑、导入和移除共享同一助手写队列；重启后的删除只核对结果，不自动继续破坏性操作。
- API 或自动化测试通过不等于 Windows、macOS 浏览器全流程已验收。

## 格式与检查

采用项目锁定版本的 Prettier，配置见 `.prettierrc.json`。统一 2 空格缩进、LF 换行、
分号和双引号，目标行宽为 100。JSX、对象、控制流和 CSS 展开排版；禁止手工压成整段单行。
长 URL、正则和不可拆的字符串可能超过行宽，不能为了行宽改变字符串的含义。

`.editorconfig` 统一编辑器基础格式。TypeScript 开启严格模式、未使用变量与参数检查。
CI 在 macOS、Windows、Linux 上运行格式、结构、类型、构建和测试检查。Linux 检查属于补充工程验证，不代表正式产品支持范围。

```bash
npm run format          # 格式化源码、测试、配置和文档
npm run format:check    # 只检查格式
npm run structure:check # 检查边界、循环依赖和入口大小
npm run typecheck       # 类型及未使用代码检查
npm run build           # 构建服务端与网页
npm test                # 自动化回归
npm run check           # 按以上顺序执行全部检查（不改写格式）
```

样式由 `styles.css` 按原层叠顺序导入。修改功能样式时在对应模块文件中操作；
调整导入顺序需验证页面样式。`shared/styles/compatibility.css` 保留旧选择器的兼容规则，
新增页面样式应放入功能模块。

服务端测试统一通过 `test/helpers/server.mjs` 创建实例，默认使用临时工作台中的
`settings.json`，不读取开发者真实工作台的启动指针。临时目录和服务由测试负责清理。
源码结构断言允许格式空白变化，不应依赖组件挤在一行的写法。

## 历史设计文档

`docs/superpowers/` 保存当时的设计和实现记录，其中旧路径按历史语境保留。
当前目录、开发约定与模块归属以本文为准。
