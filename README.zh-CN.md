# Code Workspace

[English](README.md) | 中文

Cursor / VS Code 扩展：从 Git 仓库生成**带名称的多根目录** `.code-workspace`。

当前版本：**0.1.38**。

在 Activity Bar 打开 **Code Workspace** 视图。添加本地或远程仓库，勾选需要的仓、为每个仓填写分支、填写 Name / Desc，然后拉起。每个 Name 都有**自己的 worktree 目录**，同一批仓库的不同分支会打开为**不同的 Cursor 窗口**。

启动脚本 `scripts/code-workspace.sh` 打包在 VSIX 内。本仓库是独立插件，不是 Cursor Skill，也不在 `~/.cursor/skills` 下。

## 安装

需要 Node.js / `npx`（打包）。安装脚本会检测 **Cursor** 与 **VS Code** CLI（PATH 或常见 macOS 应用路径）。

```bash
bash ./install.sh
```

在已安装的应用里分别执行 **Developer: Reload Window**。Activity Bar 中会出现 **Code Workspace**。

或：Extensions → **Install from VSIX…** → `req-slice-0.1.38.vsix`。

## 面板

顶部 Tabs：**Create** / **Existing**，底部有页脚。

### Create

包含 **Repositories**（可折叠）与 **New Code Workspace** 表单。

#### Repositories

作为输入的 Git 仓库目录，保存在 `<workspaces-folder>/repos.yaml`。

| 操作 | 作用 |
| --- | --- |
| **Add Local** | 选择已有 Git 目录。若选的是子目录，会记为 `subpath`。 |
| **Add Remote** | 输入 ssh/https URL 和分支。Clone（或 fetch + checkout）到 `reqSlice.cloneFolder`。 |
| 复选框 | 把该仓纳入下一次 Launch / Update。 |
| **Branch** | 该仓目标分支。留空表示保持当前检出。 |
| **×** | 仅从目录中移除。不删除本地 clone，也不删除已有 workspace。 |

没有仓库搜索。列表过长时可滚动。

#### New Code Workspace

| 字段 / 按钮 | 规则 |
| --- | --- |
| **Name** | 只允许字母、数字、`_`、`-`，不允许空格。非法字符会在输入时被去掉。 |
| **Desc** | 可选描述，写入 `.code-workspace`，并显示在 Existing Workspaces 列表。 |
| **Launch Workspace** | 名称尚未存在：创建 `cw-<name>/` 并打开。 |
| **Update Workspace** | 同名已存在：刷新 worktree 并重写 `.code-workspace`。 |

名称合法且至少勾选一个仓库时按钮才可点。Launch / Update 成功后表单会清空（取消勾选、清空名称和描述）。

### Existing

列出已包含对应 `.code-workspace` 的 `cw-*` 目录。Tab 上会显示数量。无区块标题，顶部为搜索框，可按 **Name** 或 **Desc** 过滤。

| 控件 | 作用 |
| --- | --- |
| **Search** | 按 Name 或 Desc 过滤（不区分大小写，子串匹配）。 |
| **Update Repos** | 把该 workspace 的 folders 载入 Create 表单（Name、Desc、勾选、分支）并切到 **Create**。可再勾选仓库，然后 **Update Workspace**。 |
| **Open** | 按已保存文件打开。不 fetch、不创建 worktree、不改写文件。 |
| **Current** | 当该 workspace **已在当前窗口**打开时替换 **Open**（禁用）。 |

### 页脚

**Workspaces folder** 默认为 `~/Documents/code-workspace`。**Change folder** / **Reveal folder** 指向该目录。

## Launch / Update 会做什么

对每个勾选的仓库，bundled 脚本会在**当前 workspace 目录内**创建（或复用）linked worktree。不会 checkout 原始 clone，也不会借用其他 workspace 的目录。

```text
~/Documents/code-workspace/
├── repos.yaml
├── repos/                                    # Add Remote 的 clone 目录
└── cw-<name>/
    ├── <repo-alias>/                         # 该 name 的 linked worktree
    ├── <other-alias>/
    └── cw-<name>.code-workspace              # 相对路径 folders
```

分支处理：

- 分支存在且未被占用 → `git worktree add <alias路径> <branch>`
- 分支已在其他 worktree 检出 → Launch **失败**，并提示占用路径
- 分支不存在 → `git worktree add -b <branch> <alias路径> <baseRef>`（`reqSlice.baseRef`，默认 `origin/production`）
- Branch 留空 → 使用源仓当前 HEAD

生成的 workspace 文件会设置 `window.title` 为 `<name> — ${rootName}`，方便区分窗口。默认在**当前应用的新窗口**打开（`vscode.openFolder` / `forceNewWindow`）——在 VS Code 里点 Open 就开 VS Code，在 Cursor 里点就开 Cursor。

Git 不允许同一分支同时在两个 worktree 中检出。若填写的 Branch 已在源仓或其他 workspace 检出，Launch 会报错并写出占用路径——先在该目录切走该分支，或换一个未被占用的分支名后再试。

## 设置

`Settings` → **Code Workspace**（`reqSlice.*`）。字符串留空则使用下表默认值。

| 设置项 | 默认值 | 含义 |
| --- | --- | --- |
| `reqSlice.parentFolder` | `~/Documents/code-workspace` | 生成的 workspace 与 `repos.yaml` |
| `reqSlice.cloneFolder` | `~/Documents/code-workspace/repos` | **Add Remote** 的 clone 目录 |
| `reqSlice.scriptPath` | 内置 `scripts/code-workspace.sh` | 覆盖启动脚本 |
| `reqSlice.baseRef` | `origin/production` | 创建**新**分支 worktree 时的基线 |
| `reqSlice.openInNewWindow` | `true` | Launch / Update / Open 时使用新窗口 |

## 命令面板

- **Code Workspace: Show Panel**
- **Code Workspace: Add Repository**（本地目录或远程 URL）
- **Code Workspace: Add Remote Repository**
- **Code Workspace: Open Existing Workspace**

## CLI（可选）

主入口是侧边栏。扩展调用脚本时始终带 `--no-open`，再由扩展打开窗口。

```bash
bash ./scripts/code-workspace.sh --name <name> --repo <SPEC> [--repo <SPEC> ...]
```

常用参数：`--parent`、`--base`、`--branch`、`--no-open`。另有：`init`、`list`、`open <name>`。

SPEC：`[worktree:|ref:]SOURCE[=ALIAS][:SUBPATH][@BRANCH]`

- 默认 `worktree:` — 在 `cw-<name>/<alias>/` 建独立 worktree
- `ref:` — 不切换分支，把源路径按原样挂进 workspace
