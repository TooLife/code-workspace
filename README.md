# Code Workspace Manager

[English](README.md) | [中文](README.zh-CN.md)

Cursor / VS Code extension that builds a **named multi-root `.code-workspace`** from Git repositories.

Each Name gets its own worktree directories, so the same repos on different branches open as different windows.

Current version: **0.1.91**.

## Install

Needs Node.js / `npx` (for packaging). One-shot install works on macOS, Linux, and Windows:

```bash
# macOS / Linux / Windows Git Bash or WSL
bash ./install.sh
# or
node ./install.js
```

```powershell
# Windows PowerShell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

Then **Developer: Reload Window**. **Code Workspace Manager** appears in the Activity Bar.

Or: Extensions → **Install from VSIX…** → `code-workspace-manager-0.1.91.vsix`.

## Usage

Open the **Code Workspace Manager** view. Top tabs are **New** / **Recent**, plus ⚙ Settings.

### New

1. Add repos with **Browse** or **From URL** (stored in `repos.yaml`).
2. Check the repos to include. Per repo, set a target **Branch** (empty = keep the current checkout) and a **From** baseline.
3. Fill **Name** (letters, digits, `_`, `-`, `.`; must be unique) and optional **Desc**.
4. Click **Create Workspace** to build `cw-<name>/` and open it.

**From URL** clones / fetches into `codeWorkspace.cloneFolder`. **×** on a row removes it from the catalog only; it does not delete local clones.

### Editing

**Edit** on a Recent item enters editing mode: Name is read-only, and the primary button becomes **Update Workspace** (refresh worktrees and rewrite the `.code-workspace`). **← Start new workspace** returns to New.

### Recent

Lists existing `cw-*` workspaces. Search by Name or Desc.

- **Open**: open the saved file as-is (no fetch, no rewrite).
- **Edit**: load the form into Editing.
- **Current**: shown (disabled) when that workspace is already open in the current window.

### Settings (⚙)

Configure the **Workspaces folder** (default `~/Documents/code-workspace`). Change it or reveal it in the OS.

## What create / update does

For each checked repo, the bundled script creates (or reuses) a linked worktree **inside this workspace’s directory**. It does not checkout the original clone, and it does not reuse another Name’s folder.

```text
~/Documents/code-workspace/
├── repos.yaml
├── repos/                         # From URL clones
└── cw-<name>/
    ├── <repo-alias>/              # linked worktree for this Name
    ├── <other-alias>/
    └── cw-<name>.code-workspace
```

- Branch exists and is free → attach that branch.
- Branch is already checked out elsewhere → fail, and report the occupying path.
- Branch does not exist → create it from that repo’s **From** (else `production`, else `codeWorkspace.baseRef`).
- Branch field empty → current HEAD of the source clone.

Opens in a new window of the current app by default. Window title is `<name> — ${rootName}`.

## Settings

`Settings` → **Code Workspace Manager** (`codeWorkspace.*`). Empty strings fall back to the defaults below.

| Setting | Default | Meaning |
| --- | --- | --- |
| `codeWorkspace.parentFolder` | `~/Documents/code-workspace` | Generated workspaces + `repos.yaml` |
| `codeWorkspace.cloneFolder` | `~/Documents/code-workspace/repos` | Destination for From URL clones |
| `codeWorkspace.scriptPath` | bundled `scripts/code-workspace.sh` | Override the launcher |
| `codeWorkspace.baseRef` | `origin/production` | Base ref when creating a new branch worktree |
| `codeWorkspace.openInNewWindow` | `true` | Open in a new window |

## Command Palette

- **Code Workspace Manager: Show Panel**
- **Code Workspace Manager: Add Repository** (local folder or remote URL)
- **Code Workspace Manager: Add Remote Repository**
- **Code Workspace Manager: Open Existing Workspace**
