# Code Workspace Manager

中文 | [English](README.en.md)

VS Code / Cursor 扩展：从一组 Git 仓库生成**带名称的多根目录** `.code-workspace`。

每个 Name 在 `cw-<name>/` 下为每个仓建独立目录。同一批仓库的不同分支会打开为不同窗口。

当前版本：**0.1.91**。

## 两种模式

每个仓都可以选 **Worktree** 或 **Checkout**（仓库行 **×** 下方的图标切换）。两种模式都会在当前 workspace 里建 `<alias>/`，差别是 Git 怎么挂这份目录。

| 模式 | 图标 | 目录 | 同一分支 |
| --- | --- | --- | --- |
| **Worktree**（默认） | 层叠 | linked worktree，共享源仓对象库 | 不能同时出现在两个 worktree；已被占用会失败并提示路径 |
| **Checkout** | 箭头 | 独立 clone 后再 checkout | 可以同时出现在两个 Name |

Checkout 的目标分支：有 **Branch** 用 Branch，否则 **From**，再否则源仓当前 HEAD。New 会记住上次模式（`repos.yaml` 的 `last_from_mode`）；Edit 回显该 `.code-workspace` 的 `from_mode`。

## 安装

需要 Node.js / `npx`（用于打包）。一键安装支持 macOS、Linux、Windows：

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

安装后在 VS Code / Cursor 中执行 **Developer: Reload Window**。Activity Bar 会出现 **Code Workspace Manager**。

也可：Extensions → **Install from VSIX…** → `code-workspace-manager-0.1.91.vsix`。

## 用法

打开左侧 **Code Workspace Manager** 面板。顶部为 **New** / **Recent**，旁有 ⚙ 设置。

### New

1. 用 **Browse** 或 **From URL** 把仓库加入目录（保存在 `repos.yaml`）。
2. 勾选要纳入本次 workspace 的仓库，按仓填写目标 **Branch**、**From**，并用 **×** 下方图标选择 **Worktree** 或 **Checkout**。Branch 可空：Worktree 表示沿用当前检出；Checkout 则退回 From（再否则源仓 HEAD）。
3. 填写 **Name**（字母、数字、`_`、`-`、`.`，不能重名）和可选 **Desc**。
4. 点 **Create Workspace**，生成 `cw-<name>/` 并打开。

**From URL** 会 clone / fetch 到 `codeWorkspace.cloneFolder`。点仓库行的 **×** 只从目录移除，不会删除本地 clone。**×** 下方的模式会记住：New 用 `repos.yaml` 的 `last_from_mode`，Edit 用该 `.code-workspace` 的 `from_mode`。

### Editing

在 Recent 点 **Edit** 进入编辑态：Name 只读，主按钮变为 **Update Workspace**（刷新 worktree 并重写 `.code-workspace`）。点 **← Start new workspace** 回到 New。

### Recent

已生成的 `cw-*` workspace 列表，按 `.code-workspace` 修改时间新到旧。可按 Name / Desc 搜索。

- **Open**：按已保存文件打开（不 fetch、不改文件）。
- **Edit**：载入表单进入 Editing。
- **Current**：该项已在当前窗口打开时显示（禁用）。

### 设置（⚙）

配置 **Workspaces folder**（默认 `~/Documents/code-workspace`），可更换或在系统中显示该目录。

## 生成结果

每个勾选的仓库会在**当前 workspace 目录内**创建（或复用）目录，不会改动源仓的检出，也不会借用其他 Name 的目录。

```text
~/Documents/code-workspace/
├── repos.yaml
├── repos/                         # From URL 的 clone
└── cw-<name>/
    ├── <repo-alias>/              # Worktree（linked）或 Checkout（独立 clone）
    ├── <other-alias>/
    └── cw-<name>.code-workspace
```

- **Worktree**（默认）：linked worktree。目标分支存在且未被占用 → 挂到该分支。已在其他 worktree 检出 → 失败，并提示占用路径。
- **Checkout**：在 `cw-<name>/<alias>/` 做独立 clone，同一分支可以同时出现在两个 Name。目标优先 **Branch**，否则 **From**，再否则源仓 HEAD。
- 目标分支不存在 → 从该仓的 **From** 创建（未选则退回 `production`，再退回 `codeWorkspace.baseRef`）。
- Worktree 且 Branch 留空 → 使用源仓当前 HEAD。

默认在当前应用的新窗口打开。窗口标题为 `<name> — ${rootName}`。

## 设置项

`Settings` → **Code Workspace Manager**（`codeWorkspace.*`）。留空则用默认值。

| 设置项 | 默认值 | 含义 |
| --- | --- | --- |
| `codeWorkspace.parentFolder` | `~/Documents/code-workspace` | 生成的 workspace 与 `repos.yaml` |
| `codeWorkspace.cloneFolder` | `~/Documents/code-workspace/repos` | From URL 的 clone 目录 |
| `codeWorkspace.scriptPath` | 内置 `scripts/code-workspace.sh` | 覆盖启动脚本 |
| `codeWorkspace.baseRef` | `origin/production` | 创建新分支 worktree 时的基线 |
| `codeWorkspace.openInNewWindow` | `true` | 用新窗口打开 |

## 命令面板

- **Code Workspace Manager: Show Panel**
- **Code Workspace Manager: Add Repository**（本地目录或远程 URL）
- **Code Workspace Manager: Add Remote Repository**
- **Code Workspace Manager: Open Existing Workspace**
