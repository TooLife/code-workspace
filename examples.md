# /req-workspace 示例

## 0. 安装侧边栏（推荐）

```bash
bash ~/.cursor/skills/req-workspace/extension/install.sh
```

Reload Window 后用左侧「Code Workspace」面板，不必手写 `--repo`。

## 1. 业务仓 + GitOps 子目录（新建统一分支）

```bash
bash ~/.cursor/skills/req-workspace/scripts/req-workspace.sh \
  --name kafka-canary-v1 \
  --repo /Users/jason/Documents/bgkj/DIEP/erp-binlog-ms=erp-binlog-ms \
  --repo /Users/jason/Documents/bgkj/tencent-gitops=gitops:tencent-prod/apps
```

结果：

```text
~/Documents/bgkj/requirements/requirements-kafka-canary-v1/
├── erp-binlog-ms/          # branch req/kafka-canary-v1
├── gitops/                 # branch req/kafka-canary-v1
└── requirements-kafka-canary-v1.code-workspace
```

Workspace folders：`erp-binlog-ms`、`gitops/tencent-prod/apps`。

## 2. 指定业务分支名

```bash
bash ~/.cursor/skills/req-workspace/scripts/req-workspace.sh \
  --name kafka-canary-v1 \
  --branch tzj_prod_kafka_canary_v1 \
  --repo /Users/jason/Documents/bgkj/DIEP/erp-binlog-ms=erp-binlog-ms \
  --repo /Users/jason/Documents/bgkj/tencent-gitops=gitops:tencent-prod/apps
```

## 3. 收编已有 /nwt worktree

```bash
bash ~/.cursor/skills/req-workspace/scripts/req-workspace.sh \
  --name kafka-canary-v1 \
  --repo 'ref:/Users/jason/Documents/bgkj/DIEP/erp-binlog-ms-tzj_prod_kafka_canary_v1=erp-binlog-ms' \
  --repo /Users/jason/Documents/bgkj/tencent-gitops=gitops:tencent-prod/apps
```

`erp-binlog-ms` 在 workspace 中为绝对路径；`gitops` 仍在需求目录内建 worktree。

## 4. 只生成不打开

```bash
bash ~/.cursor/skills/req-workspace/scripts/req-workspace.sh \
  --name dual-conn \
  --no-open \
  --repo /Users/jason/Documents/bgkj/DIEP/erp-binlog-ms \
  --repo /Users/jason/Documents/bgkj/DIEP/erp-basedata-ms
```

## 5. 打开已有切片（不重建）

```bash
bash ~/.cursor/skills/req-workspace/scripts/req-workspace.sh open dual-conn --no-open
```
