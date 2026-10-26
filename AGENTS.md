# 项目协作要求

- 默认使用中文回复。
- 产品统一使用网页端；本机能力由 npm 分发的 CWM 助手执行，不引入桌面业务客户端。
- 正式支持 macOS 和 Windows 两大系统，Linux 不属于当前正式支持范围。
- “本机”指用户当前打开并使用工作台网页的浏览器所在机器，适用于该机器上的任意浏览器；“服务端机器”指运行 API、数据库和后台任务的机器。不得将服务端操作默认解释为用户本机操作。
- Windows 与 macOS 必须具备一致的功能、页面、操作流程和完成标准。
- 本机目录选择、仓库克隆、分支与 Git worktree 创建、工具启动、Agent 会话读取与恢复必须作用于浏览器所在机器；路径、工具配置和本地状态必须区分设备，不能仅按账号或操作系统推断。
- “挂载到本机”必须在用户当前电脑真实克隆仓库、创建分支及 Git worktree，不能只保存路径或共享登记。
- 不得以禁用按钮、占位卡片、手工替代步骤或仅在服务端执行，宣称已经实现另一平台的功能。
- 跨平台修复必须在 Windows（当前可通过本机 UTM 虚拟机操作）和 macOS 分别验证，报告真实通过项、失败项和未验证项。
- 若仓库根目录存在 `.codegraph/`，理解或定位代码时先使用 CodeGraph；未建立索引时跳过。

## 代码组织与格式

- 按 [项目结构与代码规范](docs/project-structure.md) 中的功能模块组织代码。
- 前端业务放在 `apps/web/src/features/`，后端业务放在 `apps/app-server/src/modules/`；入口文件只负责装配。
- 使用项目 Prettier 配置，禁止将组件、函数和 CSS 压成整段单行。
- 提交前执行 `npm run format:check`、`npm run structure:check`、`npm run typecheck`、构建和相关测试。
- 服务端测试使用 `test/helpers/server.mjs`，避免读取真实工作台设置或数据库。

## 当前 Windows 调试计划

- 已撤回跨机器的浏览器 Git / File System Access 本地挂载方案。
- Windows 通过本机 UTM 虚拟机访问 Mac 上的工作台进行调试。
- 保留工作台与单机运行能力，网页直连浏览器所在电脑的 CWM 助手；首版验收 macOS、Windows 的 Chrome 与 Edge。
