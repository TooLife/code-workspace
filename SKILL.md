---
name: req-workspace
description: >-
  需求切片启动器：用 Cursor 侧边栏勾选仓库，一键拉起多仓 .code-workspace；
  或按需求号创建 git worktree。Use when the user says /req-workspace,
  /req-worksapce, req-workspace, 需求切片, 切片启动器, 拉起切片,
  需求工作区, 多仓 workspace, cw-xxxx, requirements-xxxx, 或要把多个仓库收进同一个
  .code-workspace。
---

# 需求切片启动器

将一次需求涉及的多个 Git 仓库收敛到统一目录，生成 Cursor Multi-root Workspace。

**主入口是侧边栏插件 Code Workspace，不是本 skill，也不是命令行。** 插件已内置 `scripts/req-workspace.sh`，安装 VSIX 后即可运行，不依赖 `~/.cursor/skills`。用户要开箱即用时：确认已安装扩展 → 引导去左侧「Code Workspace」勾选仓库并拉起。只有用户明确要求代跑、或扩展未装时，才执行下面的脚本。

## 界面（优先）

扩展是独立插件，源码在本仓库 `extension/`（运行时不读本 skill）。

```bash
bash extension/install.sh
```

装完后 `Developer: Reload Window`。面板能力：Add Local（已有 git 目录）或 Add Remote（URL + 指定分支 clone/fetch）、每仓填写分支、勾选仓库、填 Workspace name、拉起、打开已有切片。已有 workspace 用 **Update Repos** 载入当前 folders，再勾新仓后 **Update Workspace**。远程仓默认落到 `~/Documents/code-workspace/repos`（设置 `reqSlice.cloneFolder`）。每个 Workspace name 在 `cw-<slug>/<alias>/` 建独立 worktree，不 checkout 主仓、不复用其他 slug 的目录。仓目录写在 `<parent>/repos.yaml`。**Open** 不重建 worktree、不覆盖 workspace。

若扩展未装：先跑 `install.sh`，不要改用手写一长串 `--repo`。

## 目标结构（锁定）

```text
<parent>/cw-<slug>/
├── <repo-alias-1>/                      # linked worktree（默认）
├── <repo-alias-2>/                      # linked worktree 或已有路径引用
└── cw-<slug>.code-workspace             # 相对路径 folders
```

示例：`cw-kafka-canary-v1` 内含 `order-service`、`deploy` 与同名 `.code-workspace`。

## 触发

- `/req-workspace <slug> --repo <SPEC> [--repo <SPEC>...]`
- `/req-worksapce ...`（拼写容错，等同本 skill）
- 「按需求搭多仓 workspace / 建 cw-xxxx」

`<slug>`：字母、数字、`_`、`-`（不允许空格），最终目录为 `cw-<slug>`。

## 默认约定（锁定）

| 项 | 默认值 |
| --- | --- |
| 父目录 `<parent>` | `$HOME/Documents/code-workspace` |
| 需求目录 | `<parent>/cw-<slug>` |
| 基线分支 | `origin/production`（先 `git fetch`） |
| 工作分支 | `req/<slug>`（各仓统一；可用 `--branch` 覆盖） |
| worktree 落点 | 需求目录内的 `<repo-alias>/`（**不是**主仓同级的 `<repo>-<branch>`） |
| workspace 路径 | 相对 `.code-workspace` 所在目录（便于整体移动） |
| 打开方式 | 扩展用 `vscode.openFolder`；脚本为 `cursor <workspace文件>`（可用 `--no-open`） |

与 `/nwt` 的区别：`/nwt` 在主仓旁建单仓 sibling worktree；本 skill 按**需求**聚合多仓到 `cw-*`。

## SPEC 语法

每个 `--repo` 一项：

```text
SOURCE[=ALIAS][:SUBPATH][@BRANCH]
```

| 段 | 含义 | 默认 |
| --- | --- | --- |
| `SOURCE` | 已有 Git 仓路径（任意 linked worktree 亦可，脚本会解析到主仓） | 必填 |
| `ALIAS` | 需求目录内文件夹名，同时作为 workspace 展示名 | `basename(主仓)` |
| `SUBPATH` | 仅把仓内子目录挂进 workspace（整仓仍 checkout） | 整仓根 |
| `BRANCH` | 该仓目标分支。已有则 checkout 或打开已有 worktree；不存在才创建 worktree | 保持 SOURCE 当前分支 |

示例：

```bash
--repo /path/to/order-service
--repo /path/to/order-service=order-service@feature/opt
--repo /path/to/deploy=deploy:apps/prod@main
```

可选模式标记（写在 SOURCE 前）：

- `worktree:`（默认）— 在当前需求目录建独立 worktree；不 checkout 主仓、不挂其他 slug 的目录
- `ref:` — 不切换分支；workspace 使用 `SOURCE` 的绝对路径（适合已有 canary worktree / 只读挂载）

```bash
--repo 'ref:/path/to/order-service-canary=order-service'
```

## 执行步骤

1. 解析 `<slug>` 与至少一个 `--repo`；缺失则问一次后继续，不要空跑。
2. **优先跑脚本**（勿手写一长串易错命令）：

```bash
bash extension/scripts/req-workspace.sh \
  --name "<slug>" \
  --repo "<SPEC>" \
  --repo "<SPEC>"
# 常用覆盖：
#   --parent "$HOME/Documents/code-workspace"
#   --base origin/production
#   --branch "req/<slug>"   # 或业务分支名如 feature/canary-v1
#   --no-open
```

3. 脚本行为（按仓）：
   - 创建 `<parent>/cw-<slug>/`（已存在则复用，不删除）
   - `worktree` 模式：`fetch` 基线 → 在**当前需求目录** `<alias>/` 建独立 worktree（不 checkout 主仓、不复用其他 slug 的目录）
     - 目标分支可检出 → `git worktree add <alias路径> <branch>`
     - 分支已在其他 worktree 占用 → `git worktree add -b req/<slug>/<alias> <alias路径> <branch>`
     - 分支不存在 → `git worktree add -b <branch> <alias路径> <base>`
   - workspace folder 使用相对路径 `ALIAS`，保证不同 Workspace name 打开不同窗口
   - `ref` 模式：不 checkout；workspace 写绝对路径
   - 生成/覆盖 `cw-<slug>.code-workspace`
   - 默认 `cursor -n` 打开该 workspace（新窗口）

4. 向用户回报（表格）：slug、需求目录、各 ALIAS→路径/分支/模式、workspace 文件、`OPENED=1/0`。

## `.code-workspace` 模板

```json
{
  "folders": [
    { "name": "order-service", "path": "order-service" },
    { "name": "deploy", "path": "deploy/apps/prod" }
  ],
  "settings": {
    "window.title": "<slug> — ${rootName}",
    "files.exclude": {
      "**/target": true,
      "**/node_modules": true,
      "**/.git/objects": true
    }
  }
}
```

`ref` 模式的 folder 使用绝对 `path`。禁止把无关 settings 塞进文件。

## 失败处理

| 情况 | 处理 |
| --- | --- |
| `SOURCE` 不是 git 仓且非 `ref` | 停下说明，不半创建 |
| 需求目录内 `ALIAS` 已存在且不是预期 worktree | 停下，不删除、不覆盖 |
| 同分支已在其它 worktree 检出 | 当前 slug 仍建独立目录，分支名为 `req/<slug>/<alias>` |
| 无 `cursor` CLI | 仍生成 workspace，提示手动打开，`OPENED=0` |
| `SUBPATH` 不存在 | 停下，列出实际路径 |
| `open` 时 workspace 不存在 | 退出，不隐式 create |

## 禁止

- 不改业务代码、不 commit、不 push（除非用户另说）
- 不 `git worktree remove --force` / 不删已有 `cw-*` 或 `requirements-*`
- 不把 worktree 建到 `~/.cursor/worktrees/` 或主仓同级 `<repo>-<branch>`（那是 `/nwt`）
- 不在 workspace 里加入无关 folder
- 不自动扫描磁盘收录全部仓库

## 与现有工作流协作

| 场景 | 用法 |
| --- | --- |
| 全新需求、多仓联调 | 侧边栏拉起；或 `/req-workspace` 一次建齐 |
| 单仓快速开旁路分支 | 继续用 `/nwt` |
| 仓已由 `/nwt` 建好 | `--repo 'ref:<已有worktree路径>=alias'` 收编进需求 workspace |

## 附加

- 参数与退出码细节见 [reference.md](reference.md)
- 典型调用见 [examples.md](examples.md)
