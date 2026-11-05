# Code Workspace Web 工作台

Web 工作台面向 macOS 和 Windows，通过浏览器管理需求、版本、仓库与 Code Workspace。

“本机”指用户当前使用工作台网页的浏览器所在电脑，适用于该电脑上的任意浏览器；运行 API、数据库和后台任务的电脑称为“服务端机器”。两者可以是不同电脑。所有本机功能必须在 macOS 和 Windows 上具有一致的操作流程与完成标准，真实操作浏览器所在电脑。Linux 不属于当前正式支持范围。

当前实现尚有跨电脑执行、配置隔离和本地状态判断缺口，不能将下述服务端运行机制视为本机功能已经完成双系统验收。

## 运行要求与启动

需要 Node.js 22.12 或更高版本和 Git；Windows 安装 Git for Windows 并将 git.exe 加入 PATH。Workspace 创建由 TypeScript 直接调用 Git，不依赖 Bash。

```bash
npm ci
npm run build
npm start -- --parent /absolute/path/to/workspaces
```

`npm start` 在执行命令的机器上运行构建后的服务并自动打开浏览器。`npm run workbench` 使用源码启动服务并打开浏览器，页面资源仍需先构建。

开发时分别运行：

```bash
npm run dev:server -- --parent /absolute/path/to/workspaces
npm run dev:web
```

开发页面默认位于 `http://127.0.0.1:4173`，Vite 将 `/api` 代理到 `127.0.0.1:46321`。首次使用创建账号，后续输入用户名和密码登录；新增账号需要邀请码。

服务支持 `--parent`、`--port`、`--settings-file` 和 `--open`。端口默认为 46321；改变服务端口后需同步调整开发代理。也可使用 `CWM_PARENT` 和 `CWM_PORT` 环境变量。

首次启动请明确指定服务端工作台根目录。后续启动从保存的服务端设置读取根目录。账号设置中的本机根目录用于浏览器所在电脑的本地资源；保存个人路径不代表服务端数据库已经迁移，也不代表本机文件已创建。

## 当前服务端数据边界

以下文件路径均相对于服务端机器，`<parent>` 指服务端工作台根目录。本机目录、工具与会话的实际执行位置须遵守上述产品定义。

- `~/.code-workspace-manager/settings.json` 是全局启动文件，记录配置数据库位置。
- `<parent>/.workbench/workbench.sqlite` 保存设置、仓库目录、需求、版本、验收项、关系、任务和审查历史。
- `repos.yaml` 用于首次迁移已有仓库目录；迁移后的配置以数据库为准。
- `.code-workspace` 文件记录 Workspace 实际挂载内容，保留已有 Workspace 数据格式兼容性。
- `<parent>/.workbench/version-reviews/<versionId>/runs/<runId>/` 保存发布完整性审查的 Markdown 与 JSON 快照。
- `<parent>/.workbench/backups/` 保存数据库备份。
- 设置中的外部 Workspace 路径可以引用 `.code-workspace` 文件或目录；导入不会复制、移动或改写原文件。

文件索引刷新挂载快照，不覆盖需求绑定或人工验收数据。Workspace 创建使用 `packages/runtime/src/workspaces/create.ts`，编辑逻辑位于 `apps/app-server/src/modules/workspaces/edit.ts`；Git 操作通过 `packages/runtime/src/git/commands.ts` 直接传递参数执行。完整模块映射见 [项目结构与代码规范](project-structure.md)。

## Agent 会话状态

需求详情和 Workspace 详情中的 Agent 会话应读取浏览器所在电脑上各工具的最新状态，并在页面可见时每 5 秒刷新。当前读取与打开逻辑仍在服务端运行，跨电脑使用尚待修复。状态包括处理中、已完成、等待操作、已中断、失败和未知，不提供手动修改入口。

Cursor 读取本地 composer 状态，并比较最新消息与总状态的时间，识别中断后恢复、思考和工具执行中的会话；Claude Code 读取会话日志中的回复结束原因；Codex 读取最新一轮的开始、完成和中断事件；OpenCode 读取最新消息的完成时间、结束原因和错误。已完成表示最新一轮 Agent 回复结束，不代表需求已经验收。缺失、损坏或不支持的状态记录显示未知；日志只有未结束活动且超过 5 分钟未更新时也显示未知，不通过时间推断已完成。工具日志更新可能稍晚于应用中的实时状态。

## Workspace 提交记录

详情页的每个本地挂载仓库展示当前检出分支相对仓库配置的 Commit 对比分支最新远端提交（如 `origin/production..HEAD`），排除对比分支已包含的提交。默认对比分支为 production，可在新增或编辑仓库时指定（支持 production、main、release/v2 或 origin/main）。仓库卡片同时展示对比分支和是否参与版本审查。不使用本地分支或创建 Workspace 时记录的 From Branch 作为比较基线。读取前仅 fetch 配置的远端分支引用；同一仓库的多个 worktree 共用同步请求，自动同步间隔 30 秒，也可点击“刷新”立即同步。不会切换分支、修改工作区或移动本地分支。

页面显示提交号、说明、作者与时间，默认折叠，支持展开和分页加载。网络或权限错误、对比分支缺失、无共同历史时显示原因，不回退到旧引用或整个仓库历史。未提交的工作区改动不属于 commit。

## 安全与工具启动

Workspace 详情应展示本机各 Agent 的会话与自动状态，并在本机对应应用中打开会话；当前跨电脑执行缺口见上文。页面不托管 Codex 执行，也不提供网页内发送指令或停止执行。

- HTTP 服务监听服务端机器的全部网卡。允许的 Host 和 Origin 只包括 localhost 以及服务端机器自己的地址，例如虚拟机网卡 `192.168.64.1` 和局域网地址。
- 账号登录通过同源请求建立 `HttpOnly`、`SameSite=Strict` Cookie，登录会话存储在数据库中；会话无效时页面返回登录界面。
- 登录及注册接口要求 Origin 与 Host 完全一致。旧启动链接的 bootstrap 参数不能绕过账号登录。
- 打开 IDE、CLI 或独立工具的完成标准是在浏览器所在电脑打开正确项目。当前 Web 页面仍调用服务端命令执行；该实现不能满足跨电脑启动要求，需按 macOS 和 Windows 分别验收。
- Workspace 创建使用结构化仓库、分支和模式参数。
- 写任务串行执行；失败后保留 Git/文件现场，不自动删除或重试。

## 版本审查与验证

发布完整性审查由浏览器所在电脑上的 CWM 助手拉取隔离仓库快照，检查 staging 是否包含版本内分支及提交、是否多出清单外变更、合入 production 是否冲突。结论保存到中心后可以重看；审查过程不把仓库内容上传到中心。版本页默认用 Staging 内容审查：先拉取仓库快照，再由 Agent 通过本机 Git 工具比对个人分支是否进入 staging，以及 staging 多出的提交；同一趟再筛 SQL / Mapper / 实体等候选路径，把截断后的单文件 diff 交给模型，只判定表结构或字段类型变更（查询口径、参数绑定不算），每条带上分支，结论写入汇总与通知，不改变审查通过结论，也不连库。进度只展示拉取与 AI 比对两步。提交号不同时，用 patch-id 与提交说明（标题、正文）比对；唯一对应且说明相同视为已包含（提交号不同），该提交不再算多出。补丁相同但说明不同仍为未包含。审查完成后报告自动保存到中心。不把非候选路径的源码、绝对路径和邮箱发给模型；候选 diff 只进本机处理明细，中心只存脚本变更结论。处理明细留在本机审查进度里，再次审查时整份覆盖。

```bash
npm test
npm run typecheck
npm run build
```

产品由网页和服务端组成，保留单机运行能力；不新增桌面客户端或独立本地助手。网页访问成功与服务端测试通过，不能替代浏览器所在电脑的本机功能验收。
