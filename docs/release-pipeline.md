# 发布与更新流程

链路：`git push` → CI 全量校验 → 构建多架构镜像推到 ghcr.io → 本机拉取新镜像重启。

```text
push / PR                         push 到 main
    │                                  │
    ▼                                  ▼
verify (3 个系统)  ──── 全部通过 ────▶ image (buildx, amd64+arm64) ──▶ ghcr.io
                                                                        │
                                                     docker compose pull ┘
```

## 一、CI 打包

工作流 `.github/workflows/workbench.yml`，两个作业：

| 作业     | 触发                                  | 内容                                                            |
| -------- | ------------------------------------- | --------------------------------------------------------------- |
| `verify` | 任何 push 与 PR                       | macOS / Windows / Ubuntu 三平台上跑格式、结构、类型、构建、测试 |
| `image`  | 仅 main 分支的 push，且 `verify` 全绿 | buildx 构建 `linux/amd64` 与 `linux/arm64`，推送到 ghcr.io      |

镜像标签两个：`latest` 与 `commit-<短 sha>`。`latest` 便于日常拉取，
`commit-<sha>` 用于回滚到确定版本。

镜像地址：`ghcr.io/toolife/code-workspace`（仓库 owner 是大写 `TooLife`，
镜像引用必须小写，workflow 里用 `${GITHUB_REPOSITORY,,}` 转换）。

### 首次需要做的设置

1. **仓库 Settings → Actions → General → Workflow permissions**：确认 `GITHUB_TOKEN`
   有读写权限，或至少允许 workflow 里的 `packages: write`（workflow 内已声明）。
2. 首次推送后到 **GitHub 个人/组织设置 → Packages** 找到该镜像，确认为私有，
   并确认本机 `docker login ghcr.io` 用的账号有读取权限。

```bash
echo "$GITHUB_TOKEN" | docker login ghcr.io -u <你的GitHub用户名> --password-stdin
```

3. 本机拉取私有镜像需要 PAT（`read:packages` 权限）。`GITHUB_TOKEN` 只在 CI 内有效，
   本机不能用它。

### 为什么用 Node 24

`verify` 里的 `node-version` 已从 22 提到 24。原因是 `apps/assistant` 声明
`"node": ">=24 <25"`，且运行期经 `node:sqlite` 读取其他应用的数据库。
仓库根 `engines` 是 `>=22.12.0`，只覆盖中心服务，不覆盖助手。

### 为什么不需要编译器

`better-sqlite3` 的 npm 包内自带各平台预编译产物
（`prebuilds/linux-x64.node`、`linux-arm64.node` 等），`@napi-rs/keyring` 走
`optionalDependencies` 分发。所以 `npm ci` 在构建阶段不需要 node-gyp，
两个架构都能直接装上对应二进制，镜像可留在 `node:24-slim`。

## 二、部署文件

拆成两个，避免「部署」误触「本地构建」：

| 文件                              | 用途                                          |
| --------------------------------- | --------------------------------------------- |
| `deploy/docker-compose.yml`       | 部署：`image` + `pull_policy: always`，不构建 |
| `deploy/docker-compose.build.yml` | 本地开发覆盖：改成 `:local` 标签并加 `build`  |

```bash
# 日常部署（走镜像）
docker compose -f deploy/docker-compose.yml up -d

# 本地改代码后构建
docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.build.yml up -d --build
```

同时加了 `stop_grace_period: 60s`。服务在 `SIGTERM` 时会先 `queue.seal()` 再
`whenIdle()` 等写入任务排空、关闭 SQLite 句柄才退出；默认 10 秒可能不够，
超时会被 `SIGKILL`，正在跑的写任务下次启动被标记为 `interrupted`。

## 三、更新

```bash
cd /Users/jason/Documents/code-workspace-manager

docker compose pull          # 拉新镜像
docker compose up -d         # 重建容器，数据在命名卷里不受影响
docker compose ps            # 确认 healthy
docker compose logs -f app-server
```

`pull_policy: always` 保证即使镜像标签没变也会去 registry 校验一次。

### 指定版本与回滚

```bash
CWM_IMAGE_TAG=commit-abc1234 docker compose up -d
```

回滚同理，把 `CWM_IMAGE_TAG` 指到上一个可用的 `commit-<sha>` 即可。
注意数据库迁移是**单向**的（`MIGRATIONS` 只增不减），回滚镜像不会回滚表结构；
回滚前先用下面的备份命令存一份。

### 升级时的数据安全

启动时若检测到 `schema_migrations` 的版本低于代码中的迁移数，会先执行
`VACUUM INTO backups/before-migration-<时间戳>.sqlite` 再迁移。所以结构升级前
自动有备份。但**建议关键升级前手动再备一次**：

```bash
docker compose exec app-server node -e "const D=require('better-sqlite3');\
new D('/data/workbench/.workbench/workbench.sqlite')\
  .backup('/data/workbench/.workbench/backups/manual-'+Date.now()+'.sqlite')"
docker compose cp app-server:/data/workbench/.workbench/backups ./backups
```

## 四、切到 Docker 之前要注意

1. **先停掉旧的 launchd 服务。** `shared-data/RUNNING.md` 记录的是
   `launchd gui/501/com.jason.code-workspace-manager`，地址同为 `127.0.0.1:46321`。

   ```bash
   launchctl bootout gui/501/com.jason.code-workspace-manager
   ```

   该记录里指向的 `apps/shared-server/dist/main.js` 在当前代码树里已不存在，
   服务大概率已在失败重启；仍要先确认端口没被占用，否则 compose 启动会报
   `address already in use`。

2. **确认要接管哪份数据。** 现有两份数据库：

   | 文件                                      | 规模                   |
   | ----------------------------------------- | ---------------------- |
   | `data/workbench.sqlite`                   | 24 个工作区、16 个仓库 |
   | `shared-data/.workbench/workbench.sqlite` | 25 个工作区、16 个仓库 |

   两份都没有 `users` 表（迁移版本 13），容器首次启动会补上第 14 条迁移并自动建账号。
   选定一份导入：

   ```bash
   docker compose up -d app-server
   docker compose cp shared-data/.workbench/workbench.sqlite app-server:/data/workbench/.workbench/workbench.sqlite
   docker compose restart app-server
   ```

   导入前先 `docker compose stop app-server`，避免覆盖正在打开的数据库。

3. **不再配对助手。** 本机操作由 `npm start` 启动的客户端执行，没有配对码。

4. **助手连接地址不变**，仍是 `http://127.0.0.1:46321`，
   且不需要 `host.docker.internal`（中心从不主动拨号助手）。

## 五、验证清单

推一次代码后：

```bash
# CI 是否有镜像产出
gh run list --workflow=Workbench --limit 5

# 本机
docker compose pull && docker compose up -d
curl -s -H 'Host: 127.0.0.1:46321' http://127.0.0.1:46321/api/health        # {"ok":true,"mode":"central"}
curl -s -o /dev/null -w '%{http_code}\n' -H 'Host: evil.com' http://127.0.0.1:46321/api/health  # 403
docker compose ps                                                            # healthy
docker image inspect ghcr.io/toolife/code-workspace:latest --format '{{.Architecture}}'  # arm64
```

## 六、尚未接通的部分

- **镜像尚未真正构建过。** 沙箱内无 Docker，上述编排与 workflow 是按
  `better-sqlite3` prebuild 覆盖、qemu 可用性、路径布局推导出来的，
  第一次 `docker compose up -d` 与第一次 CI 运行仍需实机确认。
- **更新是手动的。** 需要自动更新可加 watchtower，但要先确认能接受
  在任务执行中被重启。
- **容器内通知 Webhook 仍不可用**，原因见
  [Docker 部署说明](docker-deployment.md#已知限制)。

## 七、SemVer 发版与客户端自更新闭环

工作流 `.github/workflows/release.yml` 监听 `v*.*.*` 标签推送，完整打通「打版 → GitHub Release → 多架构镜像 → 客户端自动发现与一键更新重启」：

1. **发版步骤**：
   ```bash
   # 1. 更新根 package.json 版本号（例如 0.2.0）并提交
   npm version 0.2.0 --no-git-tag-version
   git add package.json package-lock.json
   git commit -m "chore: 发布 v0.2.0"

   # 2. 打标签并推送至 GitHub 触发 release.yml
   git tag v0.2.0
   git push github main --tags
   ```
2. **CI 门禁**：`release.yml` 先硬校验 `vX.Y.Z` 标签与根 `package.json` 的 `version` 完全一致（杜绝无限更新提示循环），并在 macOS / Windows / Ubuntu 三平台跑通全量测试后，自动调用 `gh release create --generate-notes` 发布 Release，同时推送 `ghcr.io/toolife/code-workspace:vX.Y.Z` 与 `:latest`。
3. **本机客户端自动发现与安装**：
   - 客户端默认每 30 分钟携带 `If-None-Match` ETag 静默查询 `TooLife/code-workspace` 最新正式 Release（未变更消耗 0 配额；可选环境变量 `CWM_GITHUB_TOKEN` 提额、`CWM_UPDATE_REPO` 覆盖仓库）。
   - 发现新版本后，侧边栏底部亮起更新标识，支持弹窗一键升级或在工作台对话中输入 `/upgrade` 诊断并确认升级。
   - **表结构变更安全策略**：升级前只读解析 `backend/alembic/versions/` 新增迁移脚本与高危 DDL；同机源码后端先完成代码更新、依赖安装与前端构建，再尝试 `pg_dump` 逻辑备份至 `~/.cwm-client/backups/`、停止旧后端、通过 PostgreSQL 单事务执行 `uv run alembic upgrade head` 并重启验证（任一步失败自动回滚 Git 并拉起旧后端）；远程或 Docker 后端仅更新客户端并高亮提示服务端 `make migrate`。
   - **跨平台重启托管**：`npm start` 经纯 Node 零依赖 `frontend/client/launcher.mjs` 托管（退出码 `75` 原地重启、退出码 `76` 释放句柄离线完成 `npm ci` + `build` 根治 Windows `EBUSY`）；macOS `launchd` 模式自动在线构建并优雅交由 `KeepAlive`（辅以幂等 `launchctl kickstart`）重启。
