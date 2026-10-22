# Code Workspace Manager

面向 macOS 和 Windows 的 Web 项目工作台，通过浏览器管理 Git 仓库、多仓 Workspace、需求与版本。

项目中的“本机”统一指用户当前打开并使用工作台网页的浏览器所在电脑；运行 API、数据库和后台任务的电脑称为“服务端机器”。同一台电脑上的任意浏览器使用相同的本机定义，浏览器与服务端不必位于同一台电脑。

macOS 和 Windows 必须具有一致的功能、页面、操作流程和完成标准。选择本机目录、克隆仓库、创建分支与 Git worktree、打开工具、读取及恢复 Agent 会话等本机操作，必须真实作用于浏览器所在电脑。只保存路径、只在服务端执行或返回任务成功，均不能视为完成本机操作。Linux 不属于当前正式支持范围。

工作台界面统一在网页中使用；本机执行由 npm 分发的 CWM 助手承担。中心服务保存账号、权限、项目定义和数据库，助手保存设备路径、配置及本地任务。当前改造尚未完成双平台浏览器全流程验收，助手公共 npm 安装入口未启用。

## 运行要求

- 中心服务：Node.js 22.12 或更高版本
- CWM 助手：Node.js 24 LTS、Git 2.38 或更高版本（Windows 使用 Git for Windows）
- 如需打开开发工具，请安装对应工具并在工作台「设置」中配置命令路径

## 安装与启动

```bash
npm ci
npm run build
npm start -- --parent /absolute/path/to/workspaces
```

服务默认监听 `0.0.0.0:46321`。浏览器与服务在同一台电脑时访问 `http://127.0.0.1:46321`；跨机器使用须通过可信 HTTPS 入口访问。首次使用创建账号，后续输入用户名和密码登录。首次启动建议明确指定服务端工作台根目录；个人本机路径连接 CWM 助手后在设置中配置。

## CWM 助手开发安装

公共 npm 包尚未发布。开发验证使用仓库产生的安装包，在浏览器所在电脑安装：

```bash
npm pack --workspace cwm-assistant --pack-destination /tmp
# 将 tgz 复制到目标电脑，使用该电脑的 Node.js 24 LTS 执行：
npm install -g /path/to/cwm-assistant-0.1.0.tgz
cwm-assistant setup
```

`setup` 配置工作台地址、征询用户级自启动设置并生成一次性配对码。网页登录后完成配对和本机目录设置；首次引导可跳过，触发本机操作时会再次引导。中心登记成功而本机执行未完成时保留 Workspace ID，可继续同一任务。

macOS 使用用户 LaunchAgent，Windows 使用当前交互用户的计划任务。助手只监听 `127.0.0.1:46322`；每台电脑单独安装、配对。卸载或停止助手保留仓库和 Workspace 文件。验收状态见 [CWM 助手实施记录](docs/cwm-assistant-implementation.md)。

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
apps/assistant/      npm CLI、本机协议、设备配置及 Git 任务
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

容器部署见 [Docker 部署说明](docs/docker-deployment.md)，提交到镜像发布的完整链路见 [发布与更新流程](docs/release-pipeline.md)。
