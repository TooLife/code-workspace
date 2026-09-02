# Code Workspace Manager

[English](README.md) | [中文](README.zh-CN.md)

Cursor / VS Code extension that builds a **named multi-root `.code-workspace`** from Git repositories.

Current version: **0.1.91**.

Open the **Code Workspace Manager** view in the Activity Bar. Add local or remote repos, tick the ones you need, set a branch per repo, give it a Name and optional Desc, then launch. Each workspace name gets its **own worktree directories**, so the same repositories on different branches open as **different Cursor windows**.

The launcher `scripts/code-workspace.sh` is bundled in the VSIX. This repository is the standalone extension; it is not a Cursor Skill and does not live under `~/.cursor/skills`.

## Install

Needs Node.js / `npx` (for packaging). One-shot install works on **macOS**, **Linux**, and **Windows**:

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

The installer packages the VSIX, then installs into Cursor and/or VS Code CLIs found on `PATH` or common install locations for the current OS.

Then **Developer: Reload Window** in each app where it was installed. **Code Workspace Manager** appears in the Activity Bar.

Or: Extensions → **Install from VSIX…** → `code-workspace-manager-0.1.91.vsix`.

## Panel

Top tabs **New** / **Recent** (New becomes **Editing** while updating), plus a **⚙ Settings** control next to the tabs.

### New / Editing

Contains the workspace form first (Name / Desc / tags / Launch), then collapsible **Repositories** (same order in New and Editing). No section title above the form.

#### Repositories

Catalog of Git repos used as inputs. Stored in `<workspaces-folder>/repos.yaml`. Root keys: `parent`, `base`, `repos`. Each repo has `path`, optional `subpath` and `last_form_branch` (last **From** dropdown selection). The old `branch` key is still read.

| Action | What it does |
| --- | --- |
| **Search** | Filter the catalog by repo **alias** or **branch** (typed / current). |
| **Browse** | Pick an existing Git folder. If you pick a subfolder, it is recorded as `subpath`. |
| **From URL** | Enter an ssh/https URL and a branch. Clone (or fetch + checkout) into `codeWorkspace.cloneFolder`. |
| checkbox | Include the repo in the next Launch / Update. |
| **Branch** | Title row: alias on the left, **From:** chip right-aligned with the branch field. **New** fills From from `repos.yaml` `last_form_branch`; Branch stays empty (`New branch`). **Editing** echoes that `cw-<name>.code-workspace` (`folders` + `codeWorkspace.repos[].from_branch`; From stays empty if unset). From menu can **Fetch** (`git fetch origin --prune`) or fetch `origin/<typed>` when search has no match. Unchecked Editing rows stay empty. Empty target means keep the current checkout. |
| **×** | Remove from the catalog only. Does not delete clones or existing workspaces. |

The list fills the remaining height under the form (New and Editing) and scrolls when it is long. At least about 2 rows stay visible.

#### Workspace form

| Field / button | Rules |
| --- | --- |
| **Name** | Letters, digits, `_`, `-`, `.` only. No spaces. Invalid characters are stripped as you type. If the name already exists while on **New**, Create is blocked with a hint to use **Recent → Edit**. In **Editing**, Name is plain text (not an input). |
| **Desc** | Optional description, stored in the `.code-workspace` and shown in Recent. |
| **Selected tags** | Below Desc: checked repos as `alias` + branch chips; **×** unchecks that repo. |
| **Create Workspace** | **New** only: create `cw-<name>/` and open it. |
| **Update Workspace** | **Editing** only (via Recent → Edit): refresh worktrees and rewrite the `.code-workspace`. |

Enabled only when the name is valid, not a duplicate on **New**, and at least one repository is checked. After a successful create or update, the form is cleared (unchecked repos, empty name and description).

**Edit** from Recent enters **editing mode**: tab shows **Editing**, **Name** is plain text, and the primary button is **Update Workspace**. Use **← Start new workspace** (below the button) to clear the form and return to **New**.

### Recent

Lists `cw-*` folders that already contain a matching `.code-workspace`. The tab label shows the count. There is a search box (no section title) that filters by **Name** or **Desc**. Each item shows **N repos · alias, alias…** (from `folders[].name`); long lists ellipsize, hover to see all.

| Control | What it does |
| --- | --- |
| **Search** | Filter the list by Name or Desc (case-insensitive substring). |
| **Edit** | Load that workspace’s folders into the New/Editing form and switch to **Editing**. While that workspace is being edited, the button shows disabled orange **Editing** (same shape as **Current**, orange instead of green). |
| **Open** | Open the saved file as-is. Does not fetch, does not create worktrees, does not rewrite the file. |
| **Current** | Replaces **Open** when this workspace is already open **in the current window** (disabled). |

### Settings (⚙)

Opens a popover (shared by New / Recent) for the **Workspaces folder** (default `~/Documents/code-workspace`). **Change folder** / **Reveal folder** update or show that directory. Click outside the popover to close it.

## What Launch / Update does

For each checked repo, the bundled script creates (or reuses) a linked worktree **inside this workspace’s directory**. It does not checkout the original clone, and it does not reuse another workspace’s folder.

```text
~/Documents/code-workspace/
├── repos.yaml
├── repos/                                    # From URL clones
└── cw-<name>/
    ├── <repo-alias>/                         # linked worktree for this name
    ├── <other-alias>/
    └── cw-<name>.code-workspace              # relative folder paths
```

Branch handling:

- Branch exists and is free → `git worktree add <alias-path> <branch>`
- Branch is already checked out elsewhere → Launch **fails** and reports the occupying worktree path
- Branch does not exist → `git worktree add -b <branch> <alias-path> <from>` (`from` is the per-repo picker; if unset, `production` then global `codeWorkspace.baseRef`)
- Branch field empty → current HEAD of the source clone. **New** does not prefill the target branch; From uses `last_form_branch` from `repos.yaml`. **Editing** echoes the matching `.code-workspace` (or the workspace worktree HEAD if that file has no record)

The generated workspace file sets `window.title` to `<name> — ${rootName}` so two windows are easy to tell apart. Opening uses a **new window in the current app** by default (`vscode.openFolder` / `forceNewWindow`)—VS Code stays in VS Code, Cursor stays in Cursor.

Git cannot check out the same branch in two worktrees. If the Branch you typed is already checked out in the source clone or another workspace, Launch stops with an error naming that path—switch that checkout away, or pick a free branch name, then retry.

## Settings

`Settings` → **Code Workspace Manager** (`codeWorkspace.*`). Empty strings fall back to the defaults below. Older `reqSlice.*` string settings in `settings.json` are still read as a fallback until you rename them.

| Setting | Default | Meaning |
| --- | --- | --- |
| `codeWorkspace.parentFolder` | `~/Documents/code-workspace` | Generated workspaces + `repos.yaml` |
| `codeWorkspace.cloneFolder` | `~/Documents/code-workspace/repos` | Destination for **From URL** clones |
| `codeWorkspace.scriptPath` | bundled `scripts/code-workspace.sh` | Override the launcher |
| `codeWorkspace.baseRef` | `origin/production` | Base ref when creating a **new** branch worktree |
| `codeWorkspace.openInNewWindow` | `true` | Open launched / updated / existing workspaces in a new window |

## Command Palette

- **Code Workspace Manager: Show Panel**
- **Code Workspace Manager: Add Repository** (local folder or remote URL)
- **Code Workspace Manager: Add Remote Repository**
- **Code Workspace Manager: Open Existing Workspace**

## CLI (optional)

The side panel is the main entry. The extension always passes `--no-open` and then opens the window itself.

```bash
bash ./scripts/code-workspace.sh --name <name> --repo <SPEC> [--repo <SPEC> ...]
```

Useful flags: `--parent`, `--base`, `--branch`, `--no-open`. Also: `init`, `list`, `open <name>`.

SPEC: `[worktree:|ref:]SOURCE[=ALIAS][:SUBPATH][@BRANCH]`

- Default `worktree:` — isolated worktree under `cw-<name>/<alias>/`
- `ref:` — do not switch branches; hang the source path into the workspace as-is
