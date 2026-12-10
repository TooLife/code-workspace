# Code Workspace Manager

新工作台由三部分组成，日常从根目录 Makefile 进入：`make infra-up` 启动 PostgreSQL，`make migrate` 建表，`make dev-api` 启动 FastAPI，`make dev-web` 启动页面，`make dev-client` 启动本机执行进程。后端只保存需求、版本、仓库登记和 Workspace 定义；克隆、目录选择、打开工具和 Agent 会话由客户端执行。没有登录，也不再发布 `cwm-assistant`。旧 SQLite 文件留在磁盘上，不会自动导入 PostgreSQL。

面向 macOS 和 Windows 的 Web 项目工作台，通过浏览器管理 Git 仓库、多仓 Workspace、需求与版本。

项目中的“本机”统一指用户当前打开并使用工作台网页的浏览器所在电脑；运行 API、数据库和后台任务的电脑称为“服务端机器”。同一台电脑上的任意浏览器使用相同的本机定义，浏览器与服务端不必位于同一台电脑。

macOS 和 Windows 必须具有一致的功能、页面、操作流程和完成标准。选择本机目录、克隆仓库、创建分支与 Git worktree、打开工具、读取及恢复 Agent 会话等本机操作，必须真实作用于浏览器所在电脑。只保存路径、只在服务端执行或返回任务成功，均不能视为完成本机操作。Linux 不属于当前正式支持范围。

工作台界面由客户端托管。后端只保存项目数据，不保存账号。本机路径、工具命令和 AI 密钥留在安装客户端的电脑上。当前改造尚未完成双平台浏览器全流程验收。

## 运行要求

- 后端：Python 3.12 或更高版本、PostgreSQL 17、uv
- 客户端与页面：Node.js 22.12 或更高版本、Git 2.38 或更高版本（Windows 使用 Git for Windows）
- 如需打开开发工具，请安装对应工具。工具命令和 AI 密钥保存在客户端本机状态里，可在设置页修改

## 安装与启动

```bash
make infra-up
make migrate
make dev-api
make dev-client
```

浏览器打开客户端地址 `http://127.0.0.1:4317`。FastAPI 在 `8000`，只保存数据。没有登录，也没有单独的助手安装包。

## 本地开发

```bash
make infra-up
make migrate
make dev-api
make dev-web
make dev-client
```

开发页面在 `http://127.0.0.1:5173`，`/api`、`/health` 和 `/local` 都代理到客户端。客户端再把数据请求转给 FastAPI。浏览器直接打开 `http://127.0.0.1:4317` 时，由客户端托管已构建的页面并转发数据请求。没有登录。

## Docker 部署

容器里只跑 FastAPI 和 PostgreSQL。克隆、目录选择、打开工具和 Agent 会话不进容器，由安装在用户电脑上的客户端执行。

### 镜像

CI 在 `main` 分支校验通过后构建多架构镜像并推送到 `ghcr.io/toolife/code-workspace`：

| 标签             | 含义                             |
| ---------------- | -------------------------------- |
| `latest`         | 最新的 `main` 构建，日常更新用   |
| `commit-<短sha>` | 对应某次提交，用于固定版本与回滚 |

镜像基于 `python:3.12-slim`，只包含 FastAPI。镜像发布为私有包时，拉取前需要登录（PAT 需 `read:packages`）：

```bash
echo "$GITHUB_TOKEN" | docker login ghcr.io -u <你的GitHub用户名> --password-stdin
```

### 启动

```bash
docker compose -f deploy/docker-compose.yml up -d
docker compose -f deploy/docker-compose.yml logs -f api
```

API 默认在 `http://127.0.0.1:8000`。页面和本机操作仍用本机的 `npm start`。容器启动后执行 `make migrate` 或 `uv run alembic upgrade head`，镜像不会在启动时改表。

### 两个 compose 文件

| 文件                              | 用途                                             |
| --------------------------------- | ------------------------------------------------ |
| `deploy/docker-compose.yml`       | 部署：只 `image` + `pull_policy: always`，不构建 |
| `deploy/docker-compose.build.yml` | 本地开发覆盖：换成 `:local` 标签并加上 `build`   |
| `deploy/docker-compose.dev.yml`   | 本地开发用 PostgreSQL（`make infra-up`）         |

不要让部署文件默认构建，否则改代码后 `docker compose -f deploy/docker-compose.yml up -d` 会悄悄用上本地构建的镜像。

```bash
# 日常部署（拉镜像）
docker compose -f deploy/docker-compose.yml up -d

# 本地改代码后构建
docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.build.yml up -d --build
```

### 环境变量

| 变量               | 默认值                                                      | 作用                   |
| ------------------ | ----------------------------------------------------------- | ---------------------- |
| `CWM_IMAGE_TAG`    | `latest`                                                    | 运行的镜像标签         |
| `CWM_BIND_ADDRESS` | `127.0.0.1`                                                 | API 端口的宿主绑定地址 |
| `CWM_PORT`         | `8000`                                                      | 宿主端口               |
| `POSTGRES_DSN`     | `postgresql+asyncpg://postgres:postgres@127.0.0.1:5433/cwm` | 本机开发时的数据库地址 |

Compose 里的 API 使用容器网络中的 `postgres:5432`，不把数据库端口发布到宿主。PostgreSQL 数据在命名卷 `cwm-postgres`。旧的 `workbench.sqlite` 不会被导入。

### 更新与回滚

```bash
docker compose -f deploy/docker-compose.yml pull   # pull_policy: always 保证标签没变也会去 registry 校验
docker compose -f deploy/docker-compose.yml up -d  # 重建容器，数据在卷里不受影响
docker compose -f deploy/docker-compose.yml ps     # 确认 healthy
```

固定版本或回滚：

```bash
CWM_IMAGE_TAG=commit-abc1234 docker compose -f deploy/docker-compose.yml up -d
```

回滚镜像不会把 PostgreSQL 里已经写入的数据迁回 SQLite。动手前的代码在标签 `rollback/r0-pre-refactor`。

### 已知限制

- 能访问 API 或客户端的人都可以读写数据，没有账号边界。
- 克隆、worktree、打开 IDE、读取 Agent 会话由客户端执行。FastAPI 对目录选择、启动工具和 Workspace 物化返回 `409 LOCAL_EXECUTION_REQUIRED`。
- AI 密钥只写在客户端状态目录，不进 PostgreSQL。

### 验证

```bash
curl -s http://127.0.0.1:8000/health
```

完整说明见 [Docker 部署说明](docs/docker-deployment.md)，从提交到镜像发布的链路见 [发布与更新流程](docs/release-pipeline.md)。

## 功能与目录

- 导航覆盖工作台、需求、版本（含待排期池与归档中心）、仓库与设置全站页面。
- 需求、版本、仓库、Workspace、Staging 内容审查、推送计划、通知和归档均已接通客户端本机能力与后端持久化接口。

```text
backend/                  FastAPI 持久化、Alembic 迁移与 pytest 测试
frontend/
  src/                    React 工作台页面、设计令牌与共享逻辑
  client/                 本机客户端（页面托管、/api 反代、/local 执行、AI 对话与 runtime/）
  tests/                  页面（web）、客户端（client）与运行时（runtime）测试
  scripts/                设计令牌与模块边界静态检查
deploy/                   Dockerfile 与各环境 Docker Compose 编排文件
```

## 验证

```bash
npm run format
npm run format:check
npm run structure:check
npm test
npm run typecheck
npm run build
```

模块目录、功能 ID 对照和格式约定见 [项目结构与代码规范](docs/project-structure.md)。

详细启动参数、数据路径与安全边界见 [Web 工作台说明](docs/web-workbench.md)，数据库关系见 [工作台关系数据](docs/workbench-database-relations.md)。
