# Code Workspace

Code Workspace groups selected Git repositories into a Cursor multi-root `.code-workspace`.

Add local clones or remote URLs, choose a branch for each repository, then launch a named workspace. If the branch already exists, it is checked out or an existing worktree is reused; otherwise a worktree is created. Existing workspaces can be opened unchanged, or loaded and updated with additional repositories.

The launcher script lives at `../scripts/req-workspace.sh`.

## Install

```bash
bash ~/.cursor/skills/req-workspace/extension/install.sh
```

Then run `Developer: Reload Window`. **Code Workspace** appears in the Activity Bar.

Or: Extensions → `Install from VSIX…` → `req-slice-0.1.11.vsix`.

## Usage

1. **Add Local** — select an existing Git folder (a subfolder is recorded as `subpath`)
2. **Add Remote** — enter a Git URL and branch; the repo is cloned or fetched into `reqSlice.cloneFolder` (default `~/Documents/bgkj/repos`)
3. Search the catalog by alias, path, or branch
4. Check the repositories to include and set a branch for each
5. **Launch Workspace** — resolve branches, write the `.code-workspace`, and open it in Cursor
6. **Existing Workspaces** → **Update Repos** — load current folders, add more, then **Update Workspace**
7. **Existing Workspaces** → **Open** — open the saved workspace without changing folders

Generated workspaces default to `~/Documents/bgkj/requirements`. Change the folder at the bottom of the panel.
