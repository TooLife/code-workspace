# Code Workspace Manager

[English](README.md) | 中文

Cursor / VS Code 扩展：从 Git 仓库生成**带名称的多根目录** `.code-workspace`。

当前版本：**0.1.91**。

在 Activity Bar 打开 **Code Workspace Manager** 视图。添加本地或远程仓库，勾选需要的仓、为每个仓填写分支、填写 Name / Desc，然后拉起。每个 Name 都有**自己的 worktree 目录**，同一批仓库的不同分支会打开为**不同的 Cursor 窗口**。

启动脚本 `scripts/code-workspace.sh` 打包在 VSIX 内。本仓库是独立插件，不是 Cursor Skill，也不在 `~/.cursor/skills` 下。

## 安装

需要 Node.js / `npx`（打包）。一键安装支持 **macOS**、**Linux**、**Windows**：

```bash
# macOS / Linux / Windows Git Bash 或 WSL
bash ./install.sh
# 或
node ./install.js
```

```powershell
# Windows PowerShell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

安装脚本会打包 VSIX，并写入当前系统 `PATH` 或常见安装路径下的 Cursor / VS Code CLI。

在已安装的应用里分别执行 **Developer: Reload Window**。Activity Bar 中会出现 **Code Workspace Manager**。

或：Extensions → **Install from VSIX…** → `code-workspace-manager-0.1.91.vsix`。

## 面板

顶部 Tabs：**New** / **Recent**（更新时 New 变为 **Editing**），旁有 **⚙ Settings**。

### New / Editing

包含 workspace 表单在上（Name / Desc / 标签 / Launch），可折叠 **Repositories** 在下（New / Editing 同序）。表单上方无区块标题。

#### Repositories

作为输入的 Git 仓库目录，保存在 `<workspaces-folder>/repos.yaml`。根字段为 `parent`、`base`、`repos`；每个仓有 `path`，可选 `subpath` 与 `last_form_branch`（上次在 **From** 下拉选中的基线分支）。仍可读旧键 `branch`。

| 操作 | 作用 |
| --- | --- |
| **Search** | 按仓库 **alias** 或 **分支**（已填 / 当前）过滤。 |
| **Browse** | 选择已有 Git 目录。若选的是子目录，会记为 `subpath`。 |
| **From URL** | 输入 ssh/https URL 和分支。Clone（或 fetch + checkout）到 `codeWorkspace.cloneFolder`。 |
| 复选框 | 把该仓纳入下一次 Launch / Update。 |
| **Branch** | 标题行：仓名在左，**From:** 胶囊与下方输入框右对齐。**New** 的 From 从 `repos.yaml` 的 `last_form_branch` 回显，Branch 仍为空（`New branch`）。**Editing** 读该 `cw-<name>.code-workspace`：勾选 `folders`，From 用 `codeWorkspace.repos[].from_branch`（没有则空）。From 菜单可 **Fetch**（`git fetch origin --prune`），搜不到时按名拉 `origin/<输入>`。未勾选在 Editing 下不回显。目标留空表示保持当前检出。 |
| **×** | 仅从目录中移除。不删除本地 clone，也不删除已有 workspace。 |

列表在表单下方吃满剩余高度（New / Editing 相同），过长时可滚动；至少约保留 2 行可见高度。

#### Workspace 表单

| 字段 / 按钮 | 规则 |
| --- | --- |
| **Name** | 只允许字母、数字、`_`、`-`、`.`，不允许空格。非法字符会在输入时被去掉。在 **New** 下若名称已存在，禁止 Create，并提示走 **Recent → Edit**。**Editing** 下 Name 为纯文本（非输入框）。 |
| **Desc** | 可选描述，写入 `.code-workspace`，并显示在 Recent 列表。 |
| **已选标签** | 在 Desc 下方：已勾选仓库以 `alias` + 分支标签展示；点 **×** 取消勾选。 |
| **Create Workspace** | 仅 **New**：创建 `cw-<name>/` 并打开。 |
| **Update Workspace** | 仅 **Editing**（经 Recent → Edit）：刷新 worktree 并重写 `.code-workspace`。 |

名称合法、非 New 下的重名、且至少勾选一个仓库时按钮才可点。Create / Update 成功后表单会清空（取消勾选、清空名称和描述）。

从 Recent 点 **Edit** 会进入**编辑态**：Tab 显示 **Editing**，**Name** 为纯文本，主按钮为 **Update Workspace**。点主按钮下方的 **← Start new workspace** 可清空表单，回到 **New**。

### Recent

列出已包含对应 `.code-workspace` 的 `cw-*` 目录。Tab 上会显示数量。无区块标题，顶部为搜索框，可按 **Name** 或 **Desc** 过滤。每项显示 **N repos · alias, alias…**（来自 `folders[].name`）；过长省略，悬停可看全部。

| 控件 | 作用 |
| --- | --- |
| **Search** | 按 Name 或 Desc 过滤（不区分大小写，子串匹配）。 |
| **Edit** | 载入 New/Editing 表单并切到 **Editing**。正在编辑该项时按钮变为禁用橙色 **Editing**（形态同 **Current**，橙色而非绿色）。 |
| **Open** | 按已保存文件打开。不 fetch、不创建 worktree、不改写文件。 |
| **Current** | 当该 workspace **已在当前窗口**打开时替换 **Open**（禁用）。 |

### Settings（⚙）

弹出层（New / Recent 共用）配置 **Workspaces folder**（默认 `~/Documents/code-workspace`）。**Change folder** / **Reveal folder** 用于更换或在系统中显示该目录。点击浮层外关闭。

## Launch / Update 会做什么

对每个勾选的仓库，bundled 脚本会在**当前 workspace 目录内**创建（或复用）linked worktree。不会 checkout 原始 clone，也不会借用其他 workspace 的目录。

```text
~/Documents/code-workspace/
├── repos.yaml
├── repos/                                    # From URL 的 clone 目录
└── cw-<name>/
    ├── <repo-alias>/                         # 该 name 的 linked worktree
    ├── <other-alias>/
    └── cw-<name>.code-workspace              # 相对路径 folders
```

分支处理：

- 分支存在且未被占用 → `git worktree add <alias路径> <branch>`
- 分支已在其他 worktree 检出 → Launch **失败**，并提示占用路径
- 分支不存在 → `git worktree add -b <branch> <alias路径> <from>`（`from` 为每仓选择器；未选则先 `production`，再退回全局 `codeWorkspace.baseRef`）
- Branch 留空 → 使用源仓当前 HEAD。**New** 不预填目标分支；From 回显 `repos.yaml` 的 `last_form_branch`。**Editing** 回显对应 `.code-workspace` 里记录的分支（没有记录则用该 workspace 的 worktree HEAD）

生成的 workspace 文件会设置 `window.title` 为 `<name> — ${rootName}`，方便区分窗口。默认在**当前应用的新窗口**打开（`vscode.openFolder` / `forceNewWindow`）——在 VS Code 里点 Open 就开 VS Code，在 Cursor 里点就开 Cursor。

Git 不允许同一分支同时在两个 worktree 中检出。若填写的 Branch 已在源仓或其他 workspace 检出，Launch 会报错并写出占用路径——先在该目录切走该分支，或换一个未被占用的分支名后再试。

## 设置

`Settings` → **Code Workspace Manager**（`codeWorkspace.*`）。字符串留空则使用下表默认值。若 `settings.json` 里还有旧的 `reqSlice.*` 字符串项，会作为回退继续读取，建议改成新键名。

| 设置项 | 默认值 | 含义 |
| --- | --- | --- |
| `codeWorkspace.parentFolder` | `~/Documents/code-workspace` | 生成的 workspace 与 `repos.yaml` |
| `codeWorkspace.cloneFolder` | `~/Documents/code-workspace/repos` | **From URL** 的 clone 目录 |
| `codeWorkspace.scriptPath` | 内置 `scripts/code-workspace.sh` | 覆盖启动脚本 |
| `codeWorkspace.baseRef` | `origin/production` | 创建**新**分支 worktree 时的基线 |
| `codeWorkspace.openInNewWindow` | `true` | Launch / Update / Open 时使用新窗口 |

## 命令面板

- **Code Workspace Manager: Show Panel**
- **Code Workspace Manager: Add Repository**（本地目录或远程 URL）
- **Code Workspace Manager: Add Remote Repository**
- **Code Workspace Manager: Open Existing Workspace**

## CLI（可选）

主入口是侧边栏。扩展调用脚本时始终带 `--no-open`，再由扩展打开窗口。

```bash
bash ./scripts/code-workspace.sh --name <name> --repo <SPEC> [--repo <SPEC> ...]
```

常用参数：`--parent`、`--base`、`--branch`、`--no-open`。另有：`init`、`list`、`open <name>`。

SPEC：`[worktree:|ref:]SOURCE[=ALIAS][:SUBPATH][@BRANCH]`

- 默认 `worktree:` — 在 `cw-<name>/<alias>/` 建独立 worktree
- `ref:` — 不切换分支，把源路径按原样挂进 workspace
