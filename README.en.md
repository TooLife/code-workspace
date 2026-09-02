# Code Workspace Manager

[中文](README.md) | English

VS Code / Cursor extension that builds a **named multi-root `.code-workspace`** from Git repositories.

Each Name gets its own `cw-<name>/` directory with a folder per repo. The same repos on different branches open as different windows.

Current version: **0.1.91**.

## Two modes

Each repo can be **Worktree** or **Checkout** (icon under the row **×**). Both create `<alias>/` inside this workspace; they differ in how Git attaches that folder.

| Mode | Icon | Directory | Same branch |
| --- | --- | --- | --- |
| **Worktree** (default) | stacked layers | linked worktree, shares the source object store | cannot exist in two worktrees; occupancy fails and names the path |
| **Checkout** | arrow | independent clone, then checkout | can exist in two Names |

Checkout target: **Branch** if filled, else **From**, else the source HEAD. New remembers the last mode (`last_from_mode` in `repos.yaml`); Edit echoes `from_mode` from that `.code-workspace`.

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
2. Check the repos to include. Per repo, set **Branch**, **From**, and the mode icon under **×** (**Worktree** or **Checkout**). Empty Branch: Worktree keeps the current checkout; Checkout uses From (else the source HEAD).
3. Fill **Name** (letters, digits, `_`, `-`, `.`; must be unique) and optional **Desc**.
4. Click **Create Workspace** to build `cw-<name>/` and open it.

**From URL** clones / fetches into `codeWorkspace.cloneFolder`. **×** on a row removes it from the catalog only; it does not delete local clones. The icon under **×** is remembered: New uses `last_from_mode` from `repos.yaml`; Edit uses `from_mode` from that `.code-workspace`.

### Editing

**Edit** on a Recent item enters editing mode: Name is read-only, and the primary button becomes **Update Workspace** (refresh worktrees and rewrite the `.code-workspace`). **← Start new workspace** returns to New.

### Recent

Lists existing `cw-*` workspaces, newest `.code-workspace` first. Search by Name or Desc.

- **Open**: open the saved file as-is (no fetch, no rewrite).
- **Edit**: load the form into Editing.
- **Current**: shown (disabled) when that workspace is already open in the current window.

### Settings (⚙)

Configure the **Workspaces folder** (default `~/Documents/code-workspace`). Change it or reveal it in the OS.

## What create / update does

For each checked repo, the bundled script creates (or reuses) a directory **inside this workspace’s folder**. It does not checkout the original clone, and it does not reuse another Name’s folder.

```text
~/Documents/code-workspace/
├── repos.yaml
├── repos/                         # From URL clones
└── cw-<name>/
    ├── <repo-alias>/              # Worktree (linked) or Checkout (independent clone)
    ├── <other-alias>/
    └── cw-<name>.code-workspace
```

- **Worktree** (default): linked worktree. Branch exists and is free → attach that branch. Branch is already checked out elsewhere → fail, and report the occupying path.
- **Checkout**: independent clone of the source in `cw-<name>/<alias>/`, so the same branch can exist in two Names. Target is **Branch** if filled, else **From**, else the source HEAD.
- Branch does not exist → create it from that repo’s **From** (else `production`, else `codeWorkspace.baseRef`).
- Worktree + empty Branch → current HEAD of the source clone.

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
