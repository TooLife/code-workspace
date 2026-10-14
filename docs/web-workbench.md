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

## Agent 会话状态

需求详情和 Workspace 详情中的 Agent 会话自动读取各工具的最新状态，并在页面可见时每 5 秒刷新。状态包括处理中、已完成、等待操作、已中断、失败和未知，不提供手动修改入口。

Cursor 读取本地 composer 状态，并比较最新消息与总状态的时间，识别中断后恢复、思考和工具执行中的会话；Claude Code 读取会话日志中的回复结束原因；Codex 读取最新一轮的开始、完成和中断事件；OpenCode 读取最新消息的完成时间、结束原因和错误。已完成表示最新一轮 Agent 回复结束，不代表需求已经验收。缺失、损坏或不支持的状态记录显示未知；日志只有未结束活动且超过 5 分钟未更新时也显示未知，不通过时间推断已完成。工具日志更新可能稍晚于应用中的实时状态。

## Workspace 提交记录

详情页的每个本地挂载仓库展示当前检出分支相对仓库配置的 Commit 对比分支最新远端提交（如 `origin/production..HEAD`），排除对比分支已包含的提交。默认对比分支为 production，可在新增或编辑仓库时指定（支持 production、main、release/v2 或 origin/main）。仓库卡片同时展示对比分支和是否参与版本审查。不使用本地分支或创建 Workspace 时记录的 From Branch 作为比较基线。读取前仅 fetch 配置的远端分支引用；同一仓库的多个 worktree 共用同步请求，自动同步间隔 30 秒，也可点击“刷新”立即同步。不会切换分支、修改工作区或移动本地分支。

页面显示提交号、说明、作者与时间，默认折叠，支持展开和分页加载。网络或权限错误、对比分支缺失、无共同历史时显示原因，不回退到旧引用或整个仓库历史。未提交的工作区改动不属于 commit。

## 安全与工具启动

Workspace 详情展示本机各 Agent 的会话与自动状态，可点击会话在对应应用中打开。页面不托管 Codex 执行，也不提供网页内发送指令或停止执行。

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

统一网站和本地助手模式的账号、设备、迁移及启动方式见 [shared-workbench.md](shared-workbench.md)。单机模式继续独立可用。
