# Code Workspace Manager

面向 macOS 和 Windows 的 Web 项目工作台，通过浏览器管理 Git 仓库、多仓 Workspace、需求与版本。

项目中的“本机”统一指用户当前打开并使用工作台网页的浏览器所在电脑；运行 API、数据库和后台任务的电脑称为“服务端机器”。同一台电脑上的任意浏览器使用相同的本机定义，浏览器与服务端不必位于同一台电脑。

macOS 和 Windows 必须具有一致的功能、页面、操作流程和完成标准。选择本机目录、克隆仓库、创建分支与 Git worktree、打开工具、读取及恢复 Agent 会话等本机操作，必须真实作用于浏览器所在电脑。只保存路径、只在服务端执行或返回任务成功，均不能视为完成本机操作。Linux 不属于当前正式支持范围。

以上是产品要求。当前实现仍存在跨电脑执行、设备配置隔离和本地状态判断等缺口，已纳入项目任务；尚未完成 macOS 与 Windows 全流程验收。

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

服务默认监听 `0.0.0.0:46321`。浏览器与服务在同一台电脑时访问 `http://127.0.0.1:46321`；位于其他电脑时访问服务端机器的可达 IP 地址和端口。首次使用创建账号，后续输入用户名和密码登录。首次启动建议明确指定服务端工作台根目录；个人本机路径在设置中配置。

## 本地开发

分别在两个终端运行：

```bash
npm run dev:server -- --parent /absolute/path/to/workspaces
npm run dev:web
```

开发页面位于 `http://127.0.0.1:4173`，API 代理到本地服务，使用账号登录。

构建后也可使用 `npm run workbench -- --parent /absolute/path/to/workspaces` 启动源码服务并打开浏览器。

## 功能与目录

- 仓库和 Workspace：维护仓库目录，创建 Worktree 或独立 Checkout，导入已有 `.code-workspace`，直接打开本地开发工具。
- 需求和版本：关联仓库、分支与 Workspace，组织版本计划、验收项和结构审查报告。
- 设置：管理本地路径、工具命令、版本编号和通知配置。

```text
apps/web/            React Web 界面
apps/app-server/     服务端 API、SQLite 与后台任务
packages/contracts/  共享数据契约
packages/core/       业务逻辑
packages/runtime/    Git、Workspace 创建、文件系统与工具启动适配
test/                Web、服务端和运行时测试
docs/                使用说明与设计记录
```

## 验证

```bash
npm run format
npm run format:check
npm run structure:check
npm test
npm run typecheck
npm run build
```

模块目录、功能 ID 对照和格式约定见 [项目结构与代码规范](docs/project-structure.md)。

详细启动参数、数据路径与安全边界见 [Web 工作台说明](docs/web-workbench.md)，数据库关系见 [工作台关系数据](docs/workbench-database-relations.md)。
