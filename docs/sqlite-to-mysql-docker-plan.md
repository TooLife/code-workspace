# SQLite → MySQL 与 Docker 化迁移计划

目标：把服务端数据库从单文件 SQLite（`better-sqlite3`）迁移到本地 Docker 自建的 MySQL，
并把服务端与数据库全部部署到本地 Docker；本机能力（克隆仓库、创建 worktree、打开 IDE、
读取 Agent 会话、目录选择、系统钥匙串）仍真实作用于浏览器所在电脑。

本计划基于 2026-10-22 的代码实际状态。代码盘点结果、改造点与阶段划分均对应真实文件与行，
不做推测性描述。

## 一、必须先决策的一件事

`AGENTS.md` 写明「不引入桌面客户端或独立本地助手」。而容器化之后，
`packages/runtime/src/tools/`（启动 IDE/CLI）、`packages/runtime/src/platform/directory-picker.ts`
（本机目录选择）、`packages/runtime/src/agent-sessions/providers/`（读取 Cursor / Claude /
Codex 本机会话与 `os.homedir()` 下的日志）、`apps/app-server/src/infrastructure/credential-store.ts`
（macOS 钥匙串）都无法在容器内工作：

- 容器里没有 GUI 会话，无法 `open -na "IntelliJ IDEA.app"`；
- 容器里的 `$HOME` 不是用户真实 home，读不到 `~/.cursor/...`、`~/.claude/...`；
- 容器里 `/usr/bin/security` 与 macOS Keychain 不存在；
- 本机目录选择需要宿主机窗口系统。

要保住这些能力，只有两条路：把宿主机目录（含 `$HOME`）按原路径挂进容器，或引入一个
宿主机侧执行器（即被撤回的「本机助手」思路，`apps/assistant/dist` 是它留下的痕迹）。

按已确认的方案（服务端入容器、本机能力留宿主机），本计划采用**宿主机执行器**。
这**与 `AGENTS.md` 当前条款冲突**，需要先择一：

1. 修订 `AGENTS.md`：允许一个「不面向用户的宿主机执行器」存在，并明确它的边界与验收要求；
2. 接受本机能力降级：容器化后本机功能标记为不可用，后续单独立项。

不先解决这一点，阶段五之后的工作会反复返工。本文档按选择 1 编写。

## 二、现状盘点

### 2.1 数据库调用面

`better-sqlite3` 是同步 API，项目把它当普通函数调（无 `await`）。统计如下。

| 调用形态                         | 处数 | 迁移后对应                                                                          |
| -------------------------------- | ---- | ----------------------------------------------------------------------------------- |
| `.prepare(...)`                  | 237  | `await pool.query(...)` / `getExecutor().query(...)`                                |
| `db.transaction(fn)()`           | 24   | `withTransaction(conn, fn)`（需固定单连接 + SAVEPOINT）                             |
| `db.pragma(...)`                 | 8    | 连接参数（`charset`、`innodb_lock_wait_timeout`），`foreign_key_check` 改为校验查询 |
| `db.exec(...)`                   | 5    | 拆成 `await conn.query(...)` 逐条执行                                               |
| `.close()`                       | 16   | 连接池 `pool.end()`                                                                 |
| `db.backup(...)` / `VACUUM INTO` | 2    | `mysqldump` 子进程 / 逻辑导出                                                       |
| `.run().changes`                 | 3    | `ResultSetHeader.affectedRows`                                                      |
| `.lastInsertRowid`               | 0    | 无（主键均为应用生成的 UUID 字符串）                                                |

按文件分布，改造量集中在以下几处（括号内为语句数）：
`modules/releases/planning.ts` (34)、`modules/requirements/workspaces-routes.ts` (24)、
`modules/repositories/routes.ts` (17)、`modules/requirements/crud-routes.ts` (15)、
`modules/accounts/service.ts` (14)、`infrastructure/database.ts` (14)、
`modules/archive/routes.ts` (13)、`modules/reviews/integrity.ts` (10)、
`modules/releases/requirement-schedule.ts` (10)、`modules/jobs/queue.ts` (9)、
`infrastructure/config-store.ts` (9)。其余 18 个文件各 1～8 处。

全项目共 30 个服务端源文件直接接触数据库（`apps/web/src/features/releases/release-labels.ts`
的 `.exec(` 是正则调用，不属于数据库访问，已排除）。

### 2.2 SQLite 专有语法

| 语法                                                                                                                | 处数 | MySQL 处理                                                        |
| ------------------------------------------------------------------------------------------------------------------- | ---- | ----------------------------------------------------------------- |
| `ON CONFLICT(...) DO UPDATE SET`                                                                                    | 5    | `INSERT ... AS new ON DUPLICATE KEY UPDATE`（8.0.19+）            |
| `ON CONFLICT(...) DO NOTHING`                                                                                       | 2    | `INSERT IGNORE` 或 `ON DUPLICATE KEY UPDATE id=id`                |
| `json_extract(col, '$.x')`                                                                                          | 19   | `JSON_EXTRACT` / `col ->> '$.x'`；列类型改 `JSON`                 |
| `CHECK(...)`                                                                                                        | 8    | MySQL 8.0.16+ 原生支持，语义不变                                  |
| `TEXT PRIMARY KEY` / `id INTEGER PRIMARY KEY CHECK(id=1)`                                                           | 3    | 主键改 `VARCHAR(64)`；单例行改 `TINYINT PRIMARY KEY CHECK (id=1)` |
| `PRAGMA`                                                                                                            | 8    | 见上表                                                            |
| 视图（`effective_requirement_repositories`、`archived_requirements`、`archived_workspaces` 共 3 个，定义出现 5 次） | 5    | MySQL 支持，需去掉 SQLite 方言细节并显式声明 `ALGORITHM`          |
| `VACUUM INTO`                                                                                                       | 1    | `mysqldump`                                                       |

类型映射需要逐列处理，典型对应：

| SQLite                                                                           | MySQL                                                                                   |
| -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `TEXT`（ID/别名/路径）                                                           | `VARCHAR(64)` / `VARCHAR(191)` / `VARCHAR(512)`，**必须按用途定长**，否则无法建索引     |
| `TEXT`（JSON 载荷：`input_json`、`snapshot_json`、`logs_json`、`evidence_json`） | `JSON`；`logs_json TEXT NOT NULL DEFAULT '[]'` → `JSON NOT NULL DEFAULT (JSON_ARRAY())` |
| `REAL`（`workspaces.mtime`）                                                     | `DOUBLE`                                                                                |
| `INTEGER`（布尔：`path_exists`、`review_enabled`）                               | `TINYINT(1)`                                                                            |
| `INTEGER`（排序：`sort_order`）                                                  | `INT`                                                                                   |

两处容易踩的坑必须写进实施规范：

- **排序规则**。MySQL 默认 `utf8mb4_0900_ai_ci` 大小写不敏感，会把 `Repos/A` 与 `repos/a`
  视为同一路径。`canonical_path`、`folder_path`、`workspace_file`、`alias` 必须用
  `utf8mb4_bin`，否则索引去重会在 macOS/Windows 上产生跨平台错误行为。
- **DDL 不可回滚**。MySQL 的 DDL 隐式提交，现有迁移器把 `db.transaction(apply)()`
  包住 DDL 的做法（`infrastructure/database.ts:266`）在 MySQL 上失效。
  迁移器需改成「先执行 DDL、成功后写入版本号」，并保证每条迁移幂等。

### 2.3 被容器化直接阻断的模块

| 模块                                                                                     | 阻断原因                                                                        | 迁移后的归属                   |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------ |
| `packages/runtime/src/tools/*`（`launch.ts`、`commands.ts`、`windows.ts`、`process.ts`） | 需宿主机 GUI 会话启动 IDE/CLI                                                   | 宿主机执行器                   |
| `packages/runtime/src/platform/directory-picker.ts`                                      | 需宿主机窗口系统                                                                | 宿主机执行器                   |
| `packages/runtime/src/git/commands.ts`、`workspaces/create.ts`                           | 仓库在宿主机路径，worktree 必须落在宿主机                                       | 宿主机执行器                   |
| `packages/runtime/src/workspaces/indexing.ts`、`repos.yaml`                              | 扫描宿主机 `.code-workspace`                                                    | 宿主机执行器                   |
| `packages/runtime/src/agent-sessions/providers/*` 的 `os.homedir()`                      | 读宿主机 `$HOME` 下的 Cursor `state.vscdb`、Claude/Codex JSONL、opencode SQLite | 宿主机执行器                   |
| `infrastructure/credential-store.ts`                                                     | macOS 钥匙串 / Windows 凭据管理器                                               | 改为 Docker secret 或环境变量  |
| `infrastructure/context.ts` 的 `chokidar.watch(parent)`                                  | 监听宿主机目录                                                                  | 宿主机执行器推送，或服务端轮询 |
| `modules/accounts/access-policy.ts` 的 `os.networkInterfaces()`                          | 容器网卡 ≠ 宿主机网卡，Host/Origin 白名单失效                                   | 改为可配置白名单               |

注意 `packages/runtime/src/agent-sessions/providers/cursor.ts` 与 `opencode.ts` 用 `better-sqlite3` 以只读方式打开
**宿主机的** SQLite 文件（`state.vscdb`、opencode 数据库）。这些是外部工具的数据库，
不是本项目数据库，迁移到 MySQL 时**不应**改动它们，应随执行器留在宿主机。

### 2.4 工作台上下文（context）语义变化

现在的 `WorkbenchContextManager`（`infrastructure/context.ts`）负责：按 parent 打开 SQLite、
`switchTo` 切换、切换期间 `pause()` 任务队列、关闭时 `whenIdle()`。这些复杂度**全部来自
「一个 parent 目录 = 一个 SQLite 文件」这一事实**。

MySQL 下有两种映射方式：

- **一个工作台根对应一个 MySQL database**（推荐，阶段一采用）。与原语义 1:1，`switchTo`
  变成「切换连接池」，全项目 61 处 `contexts.current()` / `contexts.forWrite()` 调用点
  （分布在 23 个文件）全部不用改。
  代价是 database 数量等于切换过的根目录数量，需要命名与清理规则。
- 单一 database + `root_id` 租户列。架构更干净，但要在 237 处查询里加 scope 谓词，
  风险与工作量都显著更高，不建议在本次迁移中做。

本计划采用前者，并在文档与设置项中把「工作台根」显式化（数据库名由根的规范化路径哈希得出）。

## 三、目标架构

```text
┌─────────────────────────── 宿主机（macOS / Windows）───────────────────────────┐
│  浏览器 ──HTTP──▶ docker published port 46321                                 │
│                                                                              │
│  宿主机执行器（新，apps/host-agent）                                          │
│    · git clone / worktree / checkout        · 启动 IDE、CLI                   │
│    · 扫描 .code-workspace                   · 本机目录选择                     │
│    · 读 Cursor / Claude / Codex / opencode 会话                               │
│    · 推送目录变化事件                                                          │
└───────────────────────────────┬──────────────────────────────────────────────┘
                                │ HTTP + 配对令牌（host.docker.internal）
┌───────────────────────────────▼──────────────────────────────────────────────┐
│  docker compose                                                              │
│    app-server  :46321   Fastify API + 静态资源，Node 22                        │
│    mysql       8.4      业务数据库，utf8mb4_bin 标识列                         │
│    volumes:            /data/workbench（reports、backups、导出）               │
└──────────────────────────────────────────────────────────────────────────────┘
```

关键点：`app-server` 不再持有 git 进程、GUI 启动、钥匙串与 `$HOME` 访问；
这些能力统一经 `HostExecutor` 接口转发给宿主机执行器。

## 四、代码改造设计

### 4.1 数据访问层：把差异收进一层

这是整个迁移的地基。现在 30 个服务端文件直接使用 `better-sqlite3` 的方法名，
必须先把它们收敛到一个窄接口，再做方言与 async 改造，否则改动会扩散到无法回归。

新增 `apps/app-server/src/infrastructure/db/`：

```text
db/
  types.ts        Db 接口：query / get / all / execute / withTransaction
  mysql.ts        mysql2/promise 实现（连接池、事务固定单连接、SAVEPOINT 嵌套）
  migrations.ts   MySQL DDL 迁移器（幂等、不包 DDL 事务）
  schema.sql      由 MIGRATIONS 数组重新基线化的 MySQL 建表语句
```

接口形态（示意，非最终 API）：

```ts
interface Db {
  all<T>(sql: string, params?: unknown[]): Promise<T[]>;
  get<T>(sql: string, params?: unknown[]): Promise<T | undefined>;
  execute(sql: string, params?: unknown[]): Promise<{ affectedRows: number }>;
  withTransaction<T>(fn: (tx: Db) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}
```

两点设计约束：

- **事务必须绑定单连接**。连接池下 `withTransaction` 要从池里取一条连接、在该连接上
  `START TRANSACTION`，并把这条连接透传给回调，回调内的 `all/get/execute` 走同一连接。
  现有 `db.transaction(() => mutate(db))` 的隐式 db 传递在异步下不再安全。
- **保留 throw-to-rollback 语义**。`planning.ts` 的 `previewPlan` 用
  `db.transaction(() => { result = mutate(...); throw rollbackSentinel; })()` 加
  `catch (error) { if (error !== rollback) throw error }` 实现「试算后回滚」。
  异步实现里这个哨兵对象必须原样穿透，类型上要与真实错误可区分。
- **SAVEPOINT 作为防御**。当前代码里**没有**真正嵌套的事务：
  `renumber()`（`planning.ts:74`）本身不开事务，`applyPlan` 在事务内调用 `mutate → renumber`
  只是普通函数调用；`queue.create` 的执行器（`workspaces-routes.ts:268`）在自己的事务里，
  由队列串行执行，不与外层叠加。但异步化后「事务中再开事务」的门槛大幅降低
  （任何被 `await` 的辅助函数都可能顺手开一个），实现里用嵌套深度计数 +
  `SAVEPOINT sp_n` / `RELEASE` / `ROLLBACK TO` 兜住这种情况，避免静默提交外层事务。

**保留 SQLite 驱动到切换完成**。接口层同时提供 `sqlite.ts` 实现（包住现有
`better-sqlite3`，`query` 返回 `Promise.resolve`），用 `CWM_DB_DRIVER=sqlite|mysql`
切换。理由：237 处调用点的 async 改造若没有可对照的旧实现，回归测试失去基线；
阶段三到阶段五之间任何一步出问题都能立刻回退。切换验收通过后删除 `sqlite.ts` 与
`better-sqlite3` 依赖。

### 4.2 全量 async 化

60 个路由已是 `async`（64 个注册点中仅 1 个同步），但被它们调用的领域函数全是同步的，包括
`modules/accounts/service.ts`、`modules/releases/planning.ts`、`modules/requirements/queries.ts`、
`infrastructure/config-store.ts`、`modules/jobs/queue.ts`。改造顺序按依赖方向自底向上：

1. `infrastructure/db/*`（完成）
2. `infrastructure/config-store.ts`（被几乎所有模块引用，102 处语句）
3. `infrastructure/context.ts`（打开/切换/关闭改为异步）
4. `modules/*/service.ts`、`queries.ts`、`planning.ts`、`requirement-schedule.ts`
5. `modules/*/routes.ts` 增补 `await` 与错误处理
6. `modules/jobs/queue.ts`：`execute` 已是 `async`，内部 9 处调用加 `await`；
   `log()` 回调改为异步并保证写入顺序（当前是「读-改-写」JSON 数组，异步化后有丢更新风险，
   改为 `UPDATE ... SET logs_json = JSON_ARRAY_APPEND(logs_json, '$', ?)`）

必须检查的两个并发点：

- `jobs/queue.ts` 的 `log()` 是「读 `logs_json` → push → 写回」，同步时无竞争，
  异步后同一任务的并发日志会互相覆盖。改 SQL 级追加。
- `reindex()`（`context.ts:80`）目前是同步事务内完成的多语句批量写入。改为
  `withTransaction` 后，需确认 `chokidar` 触发的重入不会叠加两个并发事务。

### 4.3 方言适配清单

按 2.2 表逐条落地。需要人工判断的是：

- `repositories` 表的 `canonical_path` 与 `workspaces.workspace_file` 有 `UNIQUE` 与等值查询，
  定长上限必须覆盖真实路径长度；建议 `VARCHAR(512)` + `utf8mb4_bin`，
  并在迁移脚本里对超长值做截断告警而非静默失败。
- `logs_json`、`snapshot_json`、`input_json`、`result_json`、`evidence_json` 改 `JSON` 后，
  写入前要确保是合法 JSON（现有代码用 `JSON.stringify`，天然满足）；
  但 `snapshot_json` 有存量脏数据风险，迁移脚本需逐行校验并隔离失败行。
- `db.pragma("foreign_key_check")`（`database.ts:256`）在迁移后由 InnoDB 外键约束天然保证，
  改为一次性数据校验脚本。
- `import-routes.ts:77` 与 `versions-routes.ts:31` 的 `ON CONFLICT DO NOTHING` 要特别小心：
  MySQL 的 `INSERT IGNORE` 会连同**任何**错误一起忽略（含 JSON 非法、超长截断），
  与本意不同。改用 `INSERT ... AS new ON DUPLICATE KEY UPDATE version_id = version_id`
  （自赋值即空操作），避免误吞其他错误。

### 4.4 迁移器重写

现有 `MIGRATIONS` 数组（`database.ts`，14 项）记录的是 SQLite 演进历史，
不应在 MySQL 上重放。做法：**以最终结构为基线生成 `schema.sql`**（版本 1 = 全量建表），
后续新增变更从版本 2 开始追加。迁移器要求：

- 每条迁移幂等（`CREATE TABLE IF NOT EXISTS` / 先查 `information_schema` 再改）；
- 不把 DDL 包进事务；
- 成功后写 `schema_migrations`；失败则中止启动并输出已执行到哪一条；
- 迁移前用 `mysqldump` 落一份备份到 `/data/workbench/backups`，替代 `VACUUM INTO`。

### 4.5 备份与健康检查

`backupDatabase()`（`database.ts:280`）的 `db.backup()` 与每日保留 7 份的逻辑，
改为调用 `mysqldump --single-transaction` 输出到挂载卷，保留策略不变。
`/api/health`（`server.ts`）增加数据库连通性探测。注意 compose 的
`healthcheck` 应在容器内执行：若镜像基于 `node:22-slim`，内无 `mysqladmin`，
直接在 `health` 处理里做一次 `SELECT 1` 并用 curl/自带探针探测端口即可，
不必为此在镜像里装 MySQL 客户端。

## 五、宿主机执行器设计

### 5.1 边界

新增 `apps/host-agent`，作为**不面向用户的后台进程**运行在浏览器所在电脑。
它与服务端通过 HTTP 通信（容器→宿主机用 `host.docker.internal`），
数据方向与职责如下。

| 能力                     | 落点            | 现有实现                                   |
| ------------------------ | --------------- | ------------------------------------------ |
| 目录扫描                 | 执行器          | `runtime/src/workspaces/indexing.ts`       |
| Git 命令                 | 执行器          | `runtime/src/git/commands.ts`              |
| worktree / checkout 创建 | 执行器          | `runtime/src/workspaces/create.ts`         |
| 打开 IDE / CLI           | 执行器          | `runtime/src/tools/launch.ts`              |
| 工具路径探测             | 执行器          | `runtime/src/tools/commands.ts`            |
| 目录选择                 | 执行器          | `runtime/src/platform/directory-picker.ts` |
| Agent 会话读取           | 执行器          | `runtime/src/agent-sessions/providers/*`   |
| 目录变化事件             | 执行器 → 服务端 | `context.ts` 的 `chokidar`                 |

`packages/runtime` 的代码可直接被执行器复用（它本来就不依赖数据库与 UI），
这能显著降低执行器的实现量。需要调整的是：这些函数目前由服务端进程直接调用，
要改为「服务端发指令 → 执行器执行 → 回传结果」。

服务端侧新增执行器客户端与适配层：

```text
apps/app-server/src/infrastructure/host/
  client.ts       与执行器通信（超时、重试、配对令牌）
  executor.ts     HostExecutor 接口
  local.ts        直接调用 packages/runtime（单机开发与测试用）
  remote.ts       转发给宿主机执行器
```

保留 `local.ts` 使单机开发与 119 个测试仍可在不经执行器的情况下运行，
`CWM_HOST_MODE=local|remote` 切换。

### 5.2 安全

- 执行器只监听回环或明确配置的网卡，不接受任意来源；
- 服务端与执行器之间用配对令牌（复用 `RUNNING.md` 里既有的配对码思路），
  令牌存 Docker secret，不落数据库明文；
- 执行器的能力白名单固定为 §5.1 表中的八项，不接受任意命令执行或任意路径读写；
- 设备身份：`AGENTS.md` 要求「路径、工具配置和本地状态必须区分设备」，
  执行器注册时携带设备 ID，服务端按设备隔离本机状态（现有 `saveUserTools` 只按账号隔离，
  需扩展为 `(userId, deviceId)`）。

## 六、Docker 编排

### 6.1 文件

```text
Dockerfile                 多阶段：build（npm ci + build）→ runtime（node:22-slim）
docker-compose.yml          app-server + mysql
.env.example                MYSQL_*、CWM_ALLOWED_HOSTS、CWM_HOST_TOKEN
docker/mysql/init.sql       建库、字符集与排序规则
```

### 6.2 compose 要点

- `mysql`：`mysql:8.4`，`utf8mb4` + `utf8mb4_bin` 默认排序规则，命名卷持久化；
  `healthcheck` 用 `mysqladmin ping`；`app-server` 用 `depends_on: condition: service_healthy`。
- `app-server`：暴露 `46321`，`restart: unless-stopped`，挂载
  `/data/workbench`（reports、backups）与执行器令牌 secret；
  额外主机映射 `host.docker.internal:host-gateway` 以访问宿主机执行器。
- **不再挂载宿主机仓库目录**。git 与 worktree 由执行器处理，挂载仓库只会制造
  「容器内路径 ≠ 宿主机路径」的双份真相。
- `parent` 的职责收窄：只用于 reports/backups 落盘，不再承载数据库与 `.code-workspace` 扫描。

### 6.3 配置改造

- 删除 `~/.code-workspace-manager/settings.json` 的 `{database: ...}` 指针机制
  （`config-store.ts:readPointer/connect`），改为环境变量注入 MySQL 连接参数。
- `WORKBENCH_PARENT` 由环境变量提供，替代命令行 `--parent`。
- `access-policy.ts` 的 `machineHosts()` 改为读取 `CWM_ALLOWED_HOSTS`；
  容器内 `os.networkInterfaces()` 结果无意义，必须显式配置。
- `credential-store.ts` 的通知 Webhook 与 secret：改为从 Docker secret / 环境变量读取，
  或存入 MySQL 并用环境变量提供的密钥做 AES-GCM 加密。**不要**明文入库。
  该文件同时承担一次性迁移职责（`migrateCredentials`），迁移完成后可整体删除。

### 6.4 镜像构建注意事项

- `better-sqlite3` 与 `@napi-rs/keyring` 是原生模块。前者随迁移移除；
  后者在服务端不再需要（钥匙串能力移到执行器），可从 `app-server` 依赖中删除。
  两者都移除后，`tsup --external @napi-rs/keyring` 的构建开关一并清理。
- `projectRoot` 依赖目录布局（`main.ts` 中 `dirname(currentFile)/../../..`），
  镜像内需保持 `/app/apps/app-server/dist/main.js` 结构，或改为读取环境变量。

## 七、数据迁移

一次性脚本 `scripts/migrate-sqlite-to-mysql.mjs`，步骤：

1. 对每个存量 `workbench.sqlite` 做 `VACUUM INTO` 快照，只读打开快照；
2. 按外键拓扑顺序读取表（`repositories` → `requirements` → `workspaces` →
   `workspace_repositories` → `version_requirements` → ... → `users`/`user_settings`）；
3. 逐表批量插入 MySQL（`INSERT ... ON DUPLICATE KEY UPDATE`，可重跑）；
4. 校验：逐表行数比对、外键完整性查询、`snapshot_json` / `logs_json` 的 JSON 合法性、
   路径列在 `utf8mb4_bin` 下的唯一性冲突检测；
5. 输出报告：成功表、跳过行、失败行（含主键，便于人工修复），失败行不静默丢弃。

`shared-data/.workbench/workbench.sqlite` 与 `data/workbench.sqlite` 是当前存在的两份存量库，
迁移时都要覆盖。`shared-data/service-switch.json` 记录的旧库路径也要一并纳入清单。

视图与触发器不在数据迁移范围，由 `schema.sql` 创建。

## 八、测试与 CI

- `test/helpers/server.mjs` 目前给每个测试分配临时目录 + 临时 settings 指针，
  以保证测试之间不共享数据库。MySQL 下需要等价隔离：为每个测试文件创建
  独立 schema（如 `cwm_test_<hash>`），测试结束 `DROP`。
- 119 个测试中，`workbench-context.test.mjs`（9 个）直接验证单机切换与 SQLite 行为，
  需要按新的数据库映射重写；`workbench-settings-api.test.mjs`（10 个）、
  `workbench-create.test.mjs`（15 个）主要验证业务语义，改造后应保持通过。
- GitHub Actions（`.github/workflows/workbench.yml`）在三个 OS 上跑，
  需为 MySQL 增加 `services: mysql` 与健康等待；Linux 仅作补充验证的定位不变。
- 验收判据：`npm run format:check`、`structure:check`、`typecheck`、`build`、`test`
  全绿；`scripts/check-structure.mjs` 的模块边界与循环依赖约束不被破坏
  （新增的 `infrastructure/db/`、`infrastructure/host/` 需登记进 `docs/project-structure.md`）。

## 九、阶段划分与工作量

| 阶段 | 内容                                                                           | 产出物                                | 估算      |
| ---- | ------------------------------------------------------------------------------ | ------------------------------------- | --------- |
| 零   | 冻结基线，确认 `AGENTS.md` 条款取舍                                            | 决策记录                              | 1 人日    |
| 一   | 建数据访问层，SQLite 实现对接，237 处调用点改用接口（行为不变）                | `infrastructure/db/`                  | 4～6 人日 |
| 二   | MySQL 实现 + `schema.sql` 基线 + 迁移器重写                                    | `db/mysql.ts`、`schema.sql`           | 3～4 人日 |
| 三   | 全量 async 化（按 4.2 的依赖顺序），sqlite 驱动仍为默认                        | 改造后的服务端                        | 6～9 人日 |
| 四   | 切换默认驱动为 MySQL，跑通 119 个测试与 CI                                     | 可用的 MySQL 版                       | 3～5 人日 |
| 五   | 数据迁移脚本 + 存量库导入 + 校验                                               | `scripts/migrate-sqlite-to-mysql.mjs` | 2～3 人日 |
| 六   | `HostExecutor` 抽象 + `local` 实现（行为不变）                                 | `infrastructure/host/`                | 2～3 人日 |
| 七   | 宿主机执行器（复用 `packages/runtime`）+ 服务端 `remote` 实现 + 配对与设备隔离 | `apps/host-agent`                     | 6～8 人日 |
| 八   | Dockerfile、compose、配置与密钥改造、`access-policy` 白名单                    | 镜像与编排                            | 3～4 人日 |
| 九   | macOS / Windows 双系统本机能力验收，报告通过/失败/未验证项                     | 验收报告                              | 4～6 人日 |

合计约 34～49 人日。阶段一至四是纯服务端改造，可独立交付并回退；
阶段六之后才触碰本机能力，风险最集中的是阶段七。

## 十、风险登记

| 风险                                      | 影响                                   | 应对                                                                              |
| ----------------------------------------- | -------------------------------------- | --------------------------------------------------------------------------------- |
| async 化遗漏 `await`，事务边界错乱        | 数据不一致，且测试可能仍通过           | 阶段一保留 sqlite 驱动做对照；对 `withTransaction` 加「回调返回 Promise」类型约束 |
| `utf8mb4` 默认不区分大小写                | 路径被误判重复，跨平台行为错乱         | 标识列显式 `utf8mb4_bin`；迁移脚本检测冲突                                        |
| MySQL DDL 不可回滚                        | 迁移中途失败留下半成品结构             | 迁移器幂等 + 失败中止 + 迁移前 mysqldump                                          |
| 容器内路径 ≠ 宿主机路径                   | 本机操作「看起来成功」，实际作用于容器 | 阶段六的 `HostExecutor` 强制所有本机能力走执行器；不挂载仓库目录                  |
| 宿主机执行器引入新的信任边界              | 变成任意命令执行通道                   | 八项固定能力白名单 + 配对令牌 + 只监听回环                                        |
| 测试隔离从「临时文件」变为「临时 schema」 | 测试相互污染，偶发失败                 | 每个测试文件独立 schema，结束即 DROP                                              |
| 与 `AGENTS.md` 的产品约束冲突             | 验收标准自相矛盾                       | 阶段零先定论；若选择不引入执行器，则阶段六至九改为「本机能力标记不可用」          |

## 十一、回滚

阶段一至四全程保留 `CWM_DB_DRIVER=sqlite`，任何一步异常可单开关回退，
无需回滚代码。阶段五之后 SQLite 库只读保留，未删除。
阶段八的容器化与阶段九的执行器为新增部署形态，
停下 compose 并恢复 `npm start` 的既有单机运行方式即可回到迁移前状态。

## 十二、验收标准

1. `npm run check` 在 macOS 与 Windows 均通过，119 个测试全绿；
2. 存量库数据在 MySQL 中行数一致、外键完整、JSON 列合法；
3. `docker compose up` 后 `http://127.0.0.1:46321` 可登录、可完成既有全部业务操作；
4. 「挂载到本机」在浏览器所在电脑真实创建仓库、分支与 worktree（按 `AGENTS.md` 要求，
   须在 Windows UTM 虚拟机与 macOS 分别验证并报告真实通过/失败/未验证项）；
5. 打开 IDE 与读取 Agent 会话作用于浏览器所在电脑，而非容器；
6. 通知 Webhook 的密钥不以明文出现在数据库、日志或镜像层中。
