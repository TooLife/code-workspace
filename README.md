# Code Workspace Manager

面向 macOS 和 Windows 的 Web 项目工作台，通过浏览器管理 Git 仓库、多仓 Workspace、需求与版本。

项目中的“本机”统一指用户当前打开并使用工作台网页的浏览器所在电脑；运行 API、数据库和后台任务的电脑称为“服务端机器”。同一台电脑上的任意浏览器使用相同的本机定义，浏览器与服务端不必位于同一台电脑。

macOS 和 Windows 必须具有一致的功能、页面、操作流程和完成标准。选择本机目录、克隆仓库、创建分支与 Git worktree、打开工具、读取及恢复 Agent 会话等本机操作，必须真实作用于浏览器所在电脑。只保存路径、只在服务端执行或返回任务成功，均不能视为完成本机操作。Linux 不属于当前正式支持范围。

工作台界面统一在网页中使用；本机执行由 npm 分发的 Workspace 助手承担。中心服务保存账号、权限、项目定义和数据库，助手保存设备路径、配置及本地任务。当前改造尚未完成双平台浏览器全流程验收。

## 运行要求

- 中心服务：Node.js 22.12 或更高版本
- Workspace 助手：Node.js 22 或更高版本（推荐 24 LTS）、Git 2.38 或更高版本（Windows 使用 Git for Windows）
- 如需打开开发工具，请安装对应工具并在工作台「设置」中配置命令路径

## 安装与启动

```bash
npm ci
npm run build
npm start -- --parent /absolute/path/to/workspaces
```

服务默认监听 `0.0.0.0:46321`。浏览器与服务在同一台电脑时访问 `http://127.0.0.1:46321`；跨机器使用须通过可信 HTTPS 入口访问。首次使用创建账号，后续输入用户名和密码登录。首次启动建议明确指定服务端工作台根目录；个人本机路径连接 Workspace 助手后在设置中配置。

## Workspace 助手安装

助手通过 npm 分发，在浏览器所在电脑安装：

```bash
npm install -g cwm-assistant
```

装完即可用：安装钩子会在后台启动助手并注册登录自启动，网页顶栏的「Workspace 助手」会直接显示已连接。助手接受任何工作台接入，无需预先登记地址；装完只需要在工作台里选一次工作目录。

网页登录后在助手对话框里选择工作目录即可；首次引导可跳过，触发本机操作时会再次引导。中心登记成功而本机执行未完成时保留 Workspace ID，可继续同一任务。

macOS 使用用户 LaunchAgent，Windows 使用当前交互用户的计划任务。助手只监听 `127.0.0.1:46322`；每台电脑单独安装、配对。卸载或停止助手保留仓库和 Workspace 文件。验收状态见 [Workspace 助手实施记录](docs/cwm-assistant-implementation.md)。

## 本地开发

分别在两个终端运行：

```bash
npm run dev:server -- --parent /absolute/path/to/workspaces
npm run dev:web
```

开发页面位于 `http://127.0.0.1:4173`，API 代理到本地服务，使用账号登录。

构建后也可使用 `npm run workbench -- --parent /absolute/path/to/workspaces` 启动源码服务并打开浏览器。

## Docker 部署

容器里只跑中心服务（API、SQLite、后台任务）。Workspace 助手不容器化，仍在浏览器所在电脑用 npm 全局包安装，因此容器的操作系统与“正式支持 macOS / Windows”的边界不冲突：容器是服务端机器，本机操作仍由助手在各系统上执行。

### 镜像

CI 在 `main` 分支校验通过后构建多架构镜像并推送到 `ghcr.io/toolife/code-workspace`：

| 标签             | 含义                             |
| ---------------- | -------------------------------- |
| `latest`         | 最新的 `main` 构建，日常更新用   |
| `commit-<短sha>` | 对应某次提交，用于固定版本与回滚 |

镜像基于 `node:24-slim`，`linux/amd64` 与 `linux/arm64` 两个架构。`better-sqlite3` 与 `@napi-rs/keyring` 走 npm 包内的预编译产物，构建阶段不需要编译器。镜像发布为私有包时，拉取前需要登录（PAT 需 `read:packages`，`GITHUB_TOKEN` 只在 CI 内有效）：

```bash
echo "$GITHUB_TOKEN" | docker login ghcr.io -u <你的GitHub用户名> --password-stdin
```

### 启动

```bash
cp .env.example .env
docker compose up -d
docker compose logs -f app-server
```

首次访问 `http://127.0.0.1:46321` 会要求创建账号。

`:46321` 默认只绑 `127.0.0.1`：助手从本机回环地址访问中心，浏览器也一样。需要别的电脑访问时再改成 `0.0.0.0`，并且必须同时配 `CWM_TRUSTED_HOSTS`。

### 两个 compose 文件

| 文件                       | 用途                                             |
| -------------------------- | ------------------------------------------------ |
| `docker-compose.yml`       | 部署：只 `image` + `pull_policy: always`，不构建 |
| `docker-compose.build.yml` | 本地开发覆盖：换成 `:local` 标签并加上 `build`   |

不要让部署文件默认构建，否则改代码后 `docker compose up -d` 会悄悄用上本地构建的镜像。

```bash
# 日常部署（拉镜像）
docker compose up -d

# 本地改代码后构建
docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build
```

`stop_grace_period` 设为 60 秒。服务收到 `SIGTERM` 会先封住作业队列、等写入任务排空再关闭 SQLite 句柄；默认 10 秒常常不够，超时被 `SIGKILL` 的写入任务下次启动会变成 `interrupted` 状态。

### 环境变量

`.env.example` 里的全部变量：

| 变量                | 默认值                   | 作用                                                               |
| ------------------- | ------------------------ | ------------------------------------------------------------------ |
| `CWM_IMAGE_TAG`     | `latest`                 | 运行的镜像标签；回滚时固定到 `commit-<sha>`                        |
| `CWM_BIND_ADDRESS`  | `127.0.0.1`              | 发布端口的宿主绑定地址；跨机器访问才改 `0.0.0.0`                   |
| `CWM_PORT`          | `46321`                  | 宿主端口                                                           |
| `CWM_PUBLIC_ORIGIN` | `http://127.0.0.1:46321` | 浏览器与助手使用的地址，同时决定登录 Cookie 是否加 `Secure`        |
| `CWM_TRUSTED_HOSTS` | `127.0.0.1,localhost`    | 额外接受的 Host（只写主机名，逗号分隔）；端口发布后必须显式声明    |
| `CWM_DATA_DIR`      | 未设置                   | 挂到容器内 `/data/workbench/.workbench` 的宿主目录；不设则用命名卷 |

容器内的 `CWM_PARENT` 由 compose 固定为 `/data/workbench`，不要改到容器可写层（如 `/tmp`），否则 `docker compose down` 后数据随容器一起消失。

**`CWM_TRUSTED_HOSTS` 为什么必须配。** 中心原本靠 `os.networkInterfaces()` 判断“是否本机访问”，但 Docker 端口发布后客户端地址是网关 IP（非回环），回环规则放行不了。只设 `CWM_PUBLIC_ORIGIN` 时 `Host: 127.0.0.1:46321` 能过，`Host: localhost:46321` 仍返回 403。前提没有放宽：未列入白名单的 Host 仍 403（`LOCAL_ONLY`），跨站 `Origin` 仍 403（`INVALID_ORIGIN`）。

### 数据持久化

数据在容器内是 `/data/workbench/.workbench`：

```text
workbench.sqlite         主数据库（WAL 模式）
workbench.sqlite-wal     预写日志
workbench.sqlite-shm     共享内存索引
backups/                 每日备份，保留 7 份
reports/                 审查报告快照
```

两种挂载方式互斥：

- **不设 `CWM_DATA_DIR`**：用命名卷 `workbench-data`，数据由 Docker 管理。
- **设 `CWM_DATA_DIR`**：指向宿主持有的 `.workbench` 目录本身（里面含 `workbench.sqlite`、`backups/`、`reports/`），不是它的上级工作台根目录。容器就直接读写原来那份数据：

```bash
CWM_DATA_DIR=/Users/you/code-workspace/.workbench docker compose up -d
```

挂载已有数据库时有四点要注意：

1. 同一份数据库只能有一个进程打开。先停掉宿主机上 `npm start` 启动的中心服务，否则容器会因 `SQLITE_BUSY` 写入失败。
2. 复制数据库只能用 SQLite 在线备份，`cp` 会漏掉 WAL 中未 checkpoint 的数据：

   ```bash
   sqlite3 "file:$HOME/code-workspace/.workbench/workbench.sqlite?mode=ro" \
     ".backup '/path/to/target/workbench.sqlite'"
   ```

3. macOS 上要把该目录加进 Docker Desktop 的 Settings → Resources → File sharing，否则容器看到的是空目录。
4. 宿主机数据库里有账号、密钥和助手配对信息，挂载后原样进入容器，登录态与已配对助手可继续用；但凭证本身存在宿主机钥匙串里，容器内读不到。

手动备份并导出：

```bash
docker compose exec app-server \
  node -e "const D=require('better-sqlite3');new D('/data/workbench/.workbench/workbench.sqlite').backup('/data/workbench/.workbench/backups/manual-'+Date.now()+'.sqlite')"
docker compose cp app-server:/data/workbench/.workbench/backups ./backups
```

### 更新与回滚

```bash
docker compose pull     # pull_policy: always 保证标签没变也会去 registry 校验
docker compose up -d    # 重建容器，数据在卷里不受影响
docker compose ps       # 确认 healthy
```

固定版本或回滚：

```bash
CWM_IMAGE_TAG=commit-abc1234 docker compose up -d
```

数据库迁移是**单向**的（`MIGRATIONS` 只增不减），回滚镜像不会回滚表结构，回滚前先备份。启动时若检测到 `schema_migrations` 版本低于代码中的迁移数，会先 `VACUUM INTO backups/before-migration-<时间戳>.sqlite` 再迁移，但关键升级仍建议手动再备一次。

### 跨机器访问

局域网内可以直接走明文 HTTP：

1. `.env` 里 `CWM_BIND_ADDRESS=0.0.0.0`；
2. 把其它电脑访问用的主机名或 IP 写进 `CWM_TRUSTED_HOSTS`（不含端口）；
3. `CWM_PUBLIC_ORIGIN` 保持 `http://127.0.0.1:46321`——它只决定 Cookie 是否加 `Secure`，而 HTTP 下加了浏览器就不会保存；
4. 助手在各自电脑上单独安装，每台需要自己的 Node 22.13+（推荐 24 LTS）与 Git 2.38+。

代价是登录 Cookie 与 API 请求在网络上明文传输，只能用于可信内网。需要加密时叠加 TLS 反向代理，并把 `CWM_PUBLIC_ORIGIN` 改成 `https://<域名>`。

`http://<局域网 IP>` 不是安全上下文，`crypto.randomUUID()` 在这种页面里不存在；前端统一走 `apps/web/src/shared/lib/uuid.ts` 的 `uuid()`，在没有原生实现时用 `crypto.getRandomValues()` 拼出等价 UUID v4，功能不受影响。

### 已知限制

- **通知 Webhook 凭证不可用。** 凭证存储走 secret-service，容器内没有 DBus 会话，保存会报「保存失败：请检查平台与官方 Webhook 地址」。启用通知需要先改凭证存储方案（环境变量、Docker secret 或加密入库）。
- **仓库挂载与 Git 不在容器内。** 克隆、worktree、打开 IDE、读取 Agent 会话全部由助手在宿主机执行；中心的 `/api/workspaces/.../commits` 等端点返回 `409 ASSISTANT_REQUIRED`。镜像里刻意没有 `git` 可执行文件。
- **`npm ci` 需要网络。** 预编译产物走下载，无需编译器，但离线环境要预热构建缓存。
- **更新是手动的。** 需要自动更新可加 watchtower，但要先确认能接受任务执行中被重启。

### 验证

```bash
docker compose ps
curl -s -H 'Host: 127.0.0.1:46321' http://127.0.0.1:46321/api/health
# {"ok":true,"mode":"central"}

curl -s -o /dev/null -w '%{http_code}\n' -H 'Host: evil.com' http://127.0.0.1:46321/api/health
# 403

docker compose restart app-server   # 重启后账号与登录态应保留
```

完整说明见 [Docker 部署说明](docs/docker-deployment.md)，从提交到镜像发布的链路见 [发布与更新流程](docs/release-pipeline.md)。

## 功能与目录

- 仓库和 Workspace：维护仓库目录，创建 Worktree 或独立 Checkout，导入已有 `.code-workspace`，直接打开本地开发工具。
- 需求和版本：关联仓库、分支与 Workspace，组织版本计划、验收项和结构审查报告。
- 设置：管理本地路径、工具命令、版本编号和通知配置。

```text
apps/web/            React Web 界面
apps/app-server/     服务端 API、SQLite 与后台任务
apps/assistant/      npm CLI、本机协议、设备配置及 Git 任务
packages/contracts/  共享数据契约
packages/core/       业务逻辑
packages/runtime/    Git、Workspace 创建、文件系统与工具启动适配
test/                Web、服务端和运行时测试
docs/                使用说明与设计记录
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
