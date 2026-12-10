# Docker 部署说明

容器里只跑 FastAPI 和 PostgreSQL。克隆、目录选择、打开工具和 Agent 会话不进容器，由用户电脑上的 `npm start` 客户端执行。没有登录，也没有 `cwm-assistant`。

## 文件

```text
deploy/Dockerfile                 python:3.12-slim，只包含 FastAPI
deploy/docker-compose.yml         api + postgres，数据库端口不发布到宿主
deploy/docker-compose.build.yml   本地构建覆盖，镜像标签 code-workspace-manager/api:local
deploy/docker-compose.dev.yml     本地开发用 PostgreSQL（make infra-up）
```

## 启动

```bash
docker compose -f deploy/docker-compose.yml up -d
docker compose -f deploy/docker-compose.yml logs -f api
```

API 默认在 `http://127.0.0.1:8000`。镜像启动时不改表，随后在能连上该数据库的环境执行：

```bash
make migrate
```

页面和本机操作仍在用户电脑上：

```bash
npm start
```

浏览器打开 `http://127.0.0.1:4317`。客户端把 `/api` 转到 FastAPI。容器不回拨客户端。

本地改代码后构建：

```bash
docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.build.yml up -d --build
```

## 数据

PostgreSQL 数据在命名卷 `cwm-postgres`。Compose 里的 API 使用容器网络中的 `postgres:5432`。旧的 `workbench.sqlite` 不会被导入，也不要删除磁盘上的旧库文件。

能访问 API 或客户端的人都可以读写数据。AI 密钥只写在客户端状态目录，不进 PostgreSQL。

## 验证

```bash
curl -s http://127.0.0.1:8000/health
```

期望 `{"status":"ok"}`。目录选择、启动工具和 Workspace 物化如果打到 FastAPI，返回 `409`，错误码是 `LOCAL_EXECUTION_REQUIRED`。
