# Code Workspace Manager

本地 Web 工作台，用于管理 Git 仓库、多仓 Workspace、需求与版本。React 前端和本地 HTTP 服务运行在本机，业务数据保存到 SQLite。

## 运行要求

- Node.js 22.12 或更高版本
- Git（Windows 安装 Git for Windows，确保 git.exe 在 PATH 中）
- 如需打开开发工具，请安装对应工具并在工作台「设置」中配置命令路径

## 安装与启动

```bash
npm ci
npm run build
npm start -- --parent /absolute/path/to/workspaces
```

服务默认监听 `127.0.0.1:46321`，启动时自动打开带登录凭据的浏览器地址。首次启动建议明确指定工作台根目录；后续可在设置中切换目录。

## 本地开发

分别在两个终端运行：

```bash
npm run dev:server -- --parent /absolute/path/to/workspaces
npm run dev:web
```

开发页面位于 `http://127.0.0.1:4173`，API 代理到本地服务。页面自动建立本机会话，服务重启后也会自动恢复，无需手动登录。

构建后也可使用 `npm run workbench -- --parent /absolute/path/to/workspaces` 启动源码服务并打开浏览器。

## 功能与目录

- 仓库和 Workspace：维护仓库目录，创建 Worktree 或独立 Checkout，导入已有 `.code-workspace`，直接打开本地开发工具。
- 需求和版本：关联仓库、分支与 Workspace，组织版本计划、验收项和结构审查报告。
- 设置：管理本地路径、工具命令、模型 API 和通知配置。

```text
apps/web/            React Web 界面
apps/local-server/   本地 API、SQLite、文件索引与任务执行
packages/contracts/  共享数据契约
packages/core/       业务逻辑
packages/runtime/    Git、Workspace 创建、文件系统与工具启动适配
test/                Web、服务端和运行时测试
docs/                使用说明与设计记录
```

## 验证

```bash
npm test
npm run typecheck
npm run build
```

详细启动参数、数据路径与安全边界见 [Web 工作台说明](docs/web-workbench.md)，数据库关系见 [工作台关系数据](docs/workbench-database-relations.md)。
