# CLI 参考

见 [README.md](README.md)。扩展调用本脚本时带 `--no-open`，由扩展打开窗口。

## CLI

```bash
bash ./scripts/code-workspace.sh \
  --name <slug> \
  --repo <SPEC> \
  [--repo <SPEC> ...] \
  [--parent <dir>] \
  [--base <ref>] \
  [--branch <branch>] \
  [--desc <text>] \
  [--no-open]

bash ./scripts/code-workspace.sh init
bash ./scripts/code-workspace.sh list
bash ./scripts/code-workspace.sh open <slug>
```

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `--name` | 创建时是 | workspace name（字母/数字/`_`/`-`/`.`，无空格）；目录名 `cw-<slug>` |
| `--repo` | 创建时是（可重复） | `SOURCE[=ALIAS][:SUBPATH][@BRANCH[%FROM]]`，可选前缀 `worktree:` / `ref:` |
| `--parent` | 否 | 默认 `$HOME/Documents/code-workspace` |
| `--base` | 否 | 默认 `origin/production` |
| `--branch` | 否 | 默认 `req/<slug>` |
| `--desc` | 否 | 写入 `.code-workspace` 的 `codeWorkspace.description` |
| `--no-open` | 否 | 只生成，不调用 `cursor` |

`open` 不 fetch、不 worktree add、不改 `.code-workspace`。

## 退出码

| Code | 含义 |
| --- | --- |
| 0 | 成功（含 `OPENED=0` 仅缺 CLI） |
| 1 | 参数错误 / 前置校验失败 |
| 2 | git / worktree 操作失败 |

## 机器可读尾行

脚本 stdout 末尾固定输出：

```text
OPENED=0|1
PATH=<cw-dir>
WORKSPACE=<code-workspace-file>
```

## Worktree 选择逻辑

对每个 `worktree:` SPEC：

1. `git -C SOURCE rev-parse --git-common-dir` → 主仓根
2. `git fetch` 基线 remote
3. 若 `ALIAS` 路径已是 git worktree → 复用，校验 HEAD 分支名（不一致则告警仍继续）
4. 否则按本地分支 / `origin/branch` / 新建 `-b` 三级策略 `worktree add`

## Workspace 写入策略

- 每次运行**整文件重写** folders（以本次 `--repo` 列表为准）
- `settings.files.exclude` 含 `target` / `node_modules` / `.git/objects`
- 相对 path：`ALIAS` 或 `ALIAS/SUBPATH`
- `ref` path：规范化后的绝对路径
