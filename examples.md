# CLI 示例

侧边栏是主入口。下面仅在需要直接跑 bundled 脚本时使用。

## 0. 安装

```bash
bash ./install.sh
```

Reload Window 后用左侧「Code Workspace Manager」面板，不必手写 `--repo`。

## 1. 业务仓 + 部署仓子目录

```bash
bash ./scripts/code-workspace.sh \
  --name kafka-canary-v1 \
  --repo /path/to/order-service=order-service \
  --repo /path/to/deploy=deploy:apps/prod
```

结果：

```text
~/Documents/code-workspace/cw-kafka-canary-v1/
├── order-service/          # same branch as source HEAD (must not already be locked elsewhere)
├── deploy/                 # same branch as source HEAD
└── cw-kafka-canary-v1.code-workspace
```

Workspace folders：`order-service`、`deploy/apps/prod`。

## 2. 指定业务分支名

```bash
bash ./scripts/code-workspace.sh \
  --name kafka-canary-v1 \
  --branch feature/canary-v1 \
  --repo /path/to/order-service=order-service \
  --repo /path/to/deploy=deploy:apps/prod
```

## 3. 收编已有 worktree

```bash
bash ./scripts/code-workspace.sh \
  --name kafka-canary-v1 \
  --repo 'ref:/path/to/order-service-canary=order-service' \
  --repo /path/to/deploy=deploy:apps/prod
```

`order-service` 在 workspace 中为绝对路径；`deploy` 仍在需求目录内建 worktree。

## 4. 只生成不打开

```bash
bash ./scripts/code-workspace.sh \
  --name dual-conn \
  --no-open \
  --repo /path/to/order-service \
  --repo /path/to/inventory-service
```

## 5. 打开已有切片（不重建）

```bash
bash ./scripts/code-workspace.sh open dual-conn --no-open
```
