# /req-workspace 示例

## 0. 安装侧边栏（推荐）

```bash
bash extension/install.sh
```

Reload Window 后用左侧「Code Workspace」面板，不必手写 `--repo`。

## 1. 业务仓 + 部署仓子目录（新建统一分支）

```bash
bash extension/scripts/req-workspace.sh \
  --name kafka-canary-v1 \
  --repo /path/to/order-service=order-service \
  --repo /path/to/deploy=deploy:apps/prod
```

结果：

```text
~/Documents/code-workspace/cw-kafka-canary-v1/
├── order-service/          # branch req/kafka-canary-v1
├── deploy/                 # branch req/kafka-canary-v1
└── cw-kafka-canary-v1.code-workspace
```

Workspace folders：`order-service`、`deploy/apps/prod`。

## 2. 指定业务分支名

```bash
bash extension/scripts/req-workspace.sh \
  --name kafka-canary-v1 \
  --branch feature/canary-v1 \
  --repo /path/to/order-service=order-service \
  --repo /path/to/deploy=deploy:apps/prod
```

## 3. 收编已有 worktree

```bash
bash extension/scripts/req-workspace.sh \
  --name kafka-canary-v1 \
  --repo 'ref:/path/to/order-service-canary=order-service' \
  --repo /path/to/deploy=deploy:apps/prod
```

`order-service` 在 workspace 中为绝对路径；`deploy` 仍在需求目录内建 worktree。

## 4. 只生成不打开

```bash
bash extension/scripts/req-workspace.sh \
  --name dual-conn \
  --no-open \
  --repo /path/to/order-service \
  --repo /path/to/inventory-service
```

## 5. 打开已有切片（不重建）

```bash
bash extension/scripts/req-workspace.sh open dual-conn --no-open
```
