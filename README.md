# Code Workspace

[English](README.md) | [中文](README.zh-CN.md)

Cursor / VS Code extension that builds a **named multi-root `.code-workspace`** from Git repositories.

Current version: **0.1.38**.

Open the **Code Workspace** view in the Activity Bar. Add local or remote repos, tick the ones you need, set a branch per repo, give it a Name and optional Desc, then launch. Each workspace name gets its **own worktree directories**, so the same repositories on different branches open as **different Cursor windows**.

The launcher `scripts/code-workspace.sh` is bundled in the VSIX. This repository is the standalone extension; it is not a Cursor Skill and does not live under `~/.cursor/skills`.

## Install

Needs Node.js / `npx` (for packaging). Install detects **Cursor** and **VS Code** CLIs (PATH or common macOS app paths).

```bash
bash ./install.sh
```

Then **Developer: Reload Window** in each app where it was installed. **Code Workspace** appears in the Activity Bar.

Or: Extensions → **Install from VSIX…** → `req-slice-0.1.38.vsix`.

## Panel

Top tabs **Create** / **Existing**, plus a footer.

### Create

Contains **Repositories** (collapsible) and the **New Code Workspace** form.

#### Repositories

Catalog of Git repos used as inputs. Stored in `<workspaces-folder>/repos.yaml`.

| Action | What it does |
| --- | --- |
| **Add Local** | Pick an existing Git folder. If you pick a subfolder, it is recorded as `subpath`. |
| **Add Remote** | Enter an ssh/https URL and a branch. Clone (or fetch + checkout) into `reqSlice.cloneFolder`. |
| checkbox | Include the repo in the next Launch / Update. |
| **Branch** | Target branch for that repo. Empty means keep the current checkout. |
| **×** | Remove from the catalog only. Does not delete clones or existing workspaces. |

There is no catalog search. The list scrolls when it is long.

#### New Code Workspace

| Field / button | Rules |
| --- | --- |
| **Name** | Letters, digits, `_`, `-` only. No spaces. Invalid characters are stripped as you type. |
| **Desc** | Optional description, stored in the `.code-workspace` and shown in Existing Workspaces. |
| **Launch Workspace** | Name is new: create `cw-<name>/` and open it. |
| **Update Workspace** | Same name already exists: refresh worktrees and rewrite the `.code-workspace`. |

Enabled only when the name is valid and at least one repository is checked. After a successful launch or update, the form is cleared (unchecked repos, empty name and description).

### Existing

Lists `cw-*` folders that already contain a matching `.code-workspace`. The tab label shows the count. There is a search box (no section title) that filters by **Name** or **Desc**.

| Control | What it does |
| --- | --- |
| **Search** | Filter the list by Name or Desc (case-insensitive substring). |
| **Update Repos** | Load that workspace’s folders into the Create form (Name, Desc, checkboxes, branches) and switch to **Create**. Add more repos, then **Update Workspace**. |
| **Open** | Open the saved file as-is. Does not fetch, does not create worktrees, does not rewrite the file. |
| **Current** | Replaces **Open** when this workspace is already open **in the current window** (disabled). |

### Footer

**Workspaces folder** defaults to `~/Documents/code-workspace`. **Change folder** / **Reveal folder** point at that directory.

## What Launch / Update does

For each checked repo, the bundled script creates (or reuses) a linked worktree **inside this workspace’s directory**. It does not checkout the original clone, and it does not reuse another workspace’s folder.

```text
~/Documents/code-workspace/
├── repos.yaml
├── repos/                                    # Add Remote clones
└── cw-<name>/
    ├── <repo-alias>/                         # linked worktree for this name
    ├── <other-alias>/
    └── cw-<name>.code-workspace              # relative folder paths
```

Branch handling:

- Branch exists and is free → `git worktree add <alias-path> <branch>`
- Branch is already checked out elsewhere → Launch **fails** and reports the occupying worktree path
- Branch does not exist → `git worktree add -b <branch> <alias-path> <baseRef>` (`reqSlice.baseRef`, default `origin/production`)
- Branch field empty → current HEAD of the source clone

The generated workspace file sets `window.title` to `<name> — ${rootName}` so two windows are easy to tell apart. Opening uses a **new window in the current app** by default (`vscode.openFolder` / `forceNewWindow`)—VS Code stays in VS Code, Cursor stays in Cursor.

Git cannot check out the same branch in two worktrees. If the Branch you typed is already checked out in the source clone or another workspace, Launch stops with an error naming that path—switch that checkout away, or pick a free branch name, then retry.

## Settings

`Settings` → **Code Workspace** (`reqSlice.*`). Empty strings fall back to the defaults below.

| Setting | Default | Meaning |
| --- | --- | --- |
| `reqSlice.parentFolder` | `~/Documents/code-workspace` | Generated workspaces + `repos.yaml` |
| `reqSlice.cloneFolder` | `~/Documents/code-workspace/repos` | Destination for **Add Remote** clones |
| `reqSlice.scriptPath` | bundled `scripts/code-workspace.sh` | Override the launcher |
| `reqSlice.baseRef` | `origin/production` | Base ref when creating a **new** branch worktree |
| `reqSlice.openInNewWindow` | `true` | Open launched / updated / existing workspaces in a new window |

## Command Palette

- **Code Workspace: Show Panel**
- **Code Workspace: Add Repository** (local folder or remote URL)
- **Code Workspace: Add Remote Repository**
- **Code Workspace: Open Existing Workspace**

## CLI (optional)

The side panel is the main entry. The extension always passes `--no-open` and then opens the window itself.

```bash
bash ./scripts/code-workspace.sh --name <name> --repo <SPEC> [--repo <SPEC> ...]
```

Useful flags: `--parent`, `--base`, `--branch`, `--no-open`. Also: `init`, `list`, `open <name>`.

SPEC: `[worktree:|ref:]SOURCE[=ALIAS][:SUBPATH][@BRANCH]`

- Default `worktree:` — isolated worktree under `cw-<name>/<alias>/`
- `ref:` — do not switch branches; hang the source path into the workspace as-is
