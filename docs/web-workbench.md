# Code Workspace Web 工作台

Web 工作台是需求、版本、仓库与 Code Workspace 的本地主入口，直接通过浏览器使用。

## 运行要求与启动

需要 Node.js 22.12 或更高版本和 Git；Windows 安装 Git for Windows 并将 git.exe 加入 PATH。Workspace 创建由 TypeScript 直接调用 Git，不依赖 Bash。

```bash
npm ci
npm run build
npm start -- --parent /absolute/path/to/workspaces
```

`npm start` 运行构建后的本地服务并自动打开浏览器。`npm run workbench` 使用源码启动服务并打开浏览器，页面资源仍需先构建。

开发时分别运行：

```bash
npm run dev:server -- --parent /absolute/path/to/workspaces
npm run dev:web
```

开发页面默认位于 `http://127.0.0.1:4173`，Vite 将 `/api` 代理到 `127.0.0.1:46321`。直接访问页面即可自动建立本机会话，无需账号或启动参数。

服务支持 `--parent`、`--port`、`--settings-file` 和 `--open`。端口默认为 46321；改变服务端口后需同步调整开发代理。也可使用 `CWM_PARENT` 和 `CWM_PORT` 环境变量。

首次启动请明确指定工作台根目录。后续启动从保存的设置读取根目录，设置页支持切换工作台；切换不复制业务数据，切回原路径即可访问原工作台。

## 数据边界

- `~/.code-workspace-manager/settings.json` 是全局启动文件，记录配置数据库位置。
- `<parent>/.workbench/workbench.sqlite` 保存设置、仓库目录、需求、版本、验收项、关系、任务和审查历史。
- `repos.yaml` 用于首次迁移已有仓库目录；迁移后的配置以数据库为准。
- `.code-workspace` 文件记录 Workspace 实际挂载内容，保留已有 Workspace 数据格式兼容性。
- `<parent>/.workbench/reports/` 保存版本审查的 Markdown 与 JSON 快照。
- `<parent>/.workbench/backups/` 保存数据库备份。
- 设置中的外部 Workspace 路径可以引用 `.code-workspace` 文件或目录；导入不会复制、移动或改写原文件。

文件索引刷新挂载快照，不覆盖需求绑定或人工验收数据。Workspace 创建和编辑使用 `packages/runtime/src/workspace.ts`；Git 操作通过 `git.ts` 直接传递参数执行。

## 安全与工具启动

- HTTP 服务只绑定 `127.0.0.1`，拒绝非 loopback Host 和 Origin。
- 页面自动通过同源请求建立 `HttpOnly`、`SameSite=Strict` Cookie；服务重启导致会话失效时，前端自动恢复并最多重试原请求一次。并发请求共用一次恢复。
- 会话恢复接口只接受 loopback 客户端、与 Host 完全匹配的 Origin、同源 Fetch Metadata 和专用请求头；不向跨站页面开放。带 bootstrap 参数的旧启动链接仍兼容。
- Web 页面直接调用服务打开已配置的 IDE 或独立工具。VS Code/Cursor 通过命令行打开 Workspace；桌面应用和系统终端集成依工具和操作系统支持而定。
- Workspace 创建使用结构化仓库、分支和模式参数。
- 写任务串行执行；失败后保留 Git/文件现场，不自动删除或重试。

## 版本审查与验证

结构审查检查 Workspace、预期仓库、路径、分支与人工验收状态，并保存不可变快照。历史报告不会随 Workspace 后续变化而漂移。

```bash
npm test
npm run typecheck
npm run build
```
