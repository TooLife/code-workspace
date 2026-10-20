# Workbench Root Hot Switch Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 保存设置后，在不重启本地服务、不更换浏览器地址和认证会话的前提下，将工作台原子切换到另一个完全独立的根目录。

**Architecture:** 新增 `WorkbenchContextManager`，把根目录、SQLite、JobQueue、索引器和文件监听器组合为一个可替换上下文。设置接口先排空旧写任务并完整准备候选上下文，保存全局设置后一次性替换活动引用；任何准备失败都关闭候选资源并保留旧上下文。

**Tech Stack:** Node.js 22.12+、TypeScript、Fastify 5、better-sqlite3 13、chokidar、React 19、TanStack Query、Node Test

**Spec:** `docs/superpowers/specs/2026-09-10-workbench-hot-switch-design.md`

## Global Constraints

- 每个根目录使用独立的 `<root>/.workbench/workbench.sqlite`、`reports/` 和 `backups/`，不得复制旧工作台数据。
- HTTP 服务继续绑定同一 `127.0.0.1` 端口，bootstrap token、Cookie 和浏览器 URL 在切换中保持不变。
- `repos.yaml` 和 `.code-workspace` 继续是文件系统权威来源，SQLite 只保存工作台业务关系。
- 切换时先阻止新写请求，再等待已开始 Job 完成；读请求在提交前继续读取旧上下文。
- 初始化、索引或配置持久化失败时不得改变活动上下文。
- 不增加依赖，不改变 Node.js `>=22.12.0` 基线，不自动迁移或删除用户文件。
- 保留当前工作区未提交修改；执行期间不创建提交，除非用户另行明确授权。

---

### Task 1: 可排空的 JobQueue 与工作台上下文

**Files:**

- Create: `apps/app-server/src/context.ts`
- Modify: `apps/app-server/src/jobs.ts`
- Test: `test/workbench-context.test.mjs`

**Interfaces:**

- Consumes: `openDatabase(dataDirectory)`、`backupDatabase(db, dataDirectory)`、`JobQueue`、runtime 的 Catalog/Workspace 扫描函数。
- Produces: `WorkbenchContext`、`WorkbenchContextSettings`、`createWorkbenchContext(options)`、`WorkbenchContextManager.current()`、`WorkbenchContextManager.forWrite()`、`WorkbenchContextManager.switchTo(settings, persist)`、`WorkbenchContextManager.close()`、`JobQueue.whenIdle()`。

- [ ] **Step 1: 写 Job 排空和上下文回滚的失败测试**

```js
test("context switch waits for jobs and rolls back a failed candidate", async () => {
  const first = fakeContext("/a");
  const manager = new WorkbenchContextManager(first, async (settings) => {
    if (settings.parentFolder === "/broken") throw new Error("candidate failed");
    return fakeContext(settings.parentFolder);
  });
  let release;
  first.queue.create(
    "write",
    {},
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  const switching = manager.switchTo(settings("/b"), () => undefined);
  assert.equal(manager.forWrite, undefined);
  assert.equal(manager.current().parent, "/a");
  release();
  await switching;
  assert.equal(manager.current().parent, "/b");
  await assert.rejects(
    manager.switchTo(settings("/broken"), () => undefined),
    /candidate failed/,
  );
  assert.equal(manager.current().parent, "/b");
});
```

- [ ] **Step 2: 运行定向测试并确认失败原因**

Run: `node --test test/workbench-context.test.mjs`

Expected: FAIL，因为 `context.ts` 和 `JobQueue.whenIdle()` 尚不存在。

- [ ] **Step 3: 为 JobQueue 增加只读排空接口**

```ts
whenIdle(): Promise<void> {
  return this.tail;
}
```

- [ ] **Step 4: 实现上下文创建、索引、监听与原子替换**

```ts
export interface WorkbenchContextSettings {
  parentFolder: string;
  catalogFile: string;
  workspaceSources: string[];
  tools: Record<"vscode" | "cursor" | "claude" | "codex", string>;
}

export interface WorkbenchContext {
  parent: string;
  dataDirectory: string;
  reportsDirectory: string;
  db: WorkbenchDatabase;
  queue: JobQueue;
  reindex(): { catalog: ReturnType<typeof loadCatalog>; workspaces: WorkspaceRecord[] };
  close(): Promise<void>;
}

export class WorkbenchSwitchingError extends Error {
  readonly code = "WORKBENCH_SWITCHING";
}

export class WorkbenchContextManager {
  current(): WorkbenchContext;
  forWrite(): WorkbenchContext;
  async switchTo(
    settings: WorkbenchContextSettings,
    persist: (settings: WorkbenchContextSettings) => void,
  ): Promise<WorkbenchContext>;
  async close(): Promise<void>;
}
```

`switchTo` 按固定顺序执行：设置 switching 标记、等待 `old.queue.whenIdle()`、创建并完成候选索引、调用 `persist(settings)`、替换 active 引用、清除 switching 标记、关闭旧 watcher 和数据库。候选创建或 persist 抛错时关闭候选、清除标记并重新抛出，active 保持旧值。

- [ ] **Step 5: 运行定向测试确认上下文行为通过**

Run: `node --test test/workbench-context.test.mjs`

Expected: PASS，覆盖等待、成功切换、候选失败回滚和旧上下文关闭。

### Task 2: Fastify API 改为动态上下文并实现热切换

**Files:**

- Modify: `apps/app-server/src/server.ts`
- Modify: `test/workbench-settings-api.test.mjs`

**Interfaces:**

- Consumes: Task 1 的 `createWorkbenchContext`、`WorkbenchContextManager` 和 `WorkbenchSwitchingError`。
- Produces: `GET /api/health` 的动态 `parent`；`PATCH /api/settings` 的原子切换；所有读写路由按请求捕获正确上下文。

- [ ] **Step 1: 写 A 到 B 再回 A 的失败集成测试**

```js
test("settings hot-switches between isolated workbench roots", async () => {
  const app = await buildServer({
    parent: rootA,
    projectRoot,
    settingsFile,
    auth: false,
    watch: false,
  });
  const created = await app.inject({
    method: "POST",
    url: "/api/requirements",
    payload: { key: "REQ-A", title: "Only in A", acceptanceItems: [], repositories: [] },
  });
  assert.equal(created.statusCode, 201);

  const toB = await app.inject({
    method: "PATCH",
    url: "/api/settings",
    payload: payloadFor(rootB),
  });
  assert.equal(toB.statusCode, 200, toB.body);
  assert.equal(toB.json().activeParent, rootB);
  assert.equal(toB.json().restartRequired, false);
  assert.deepEqual((await app.inject({ method: "GET", url: "/api/requirements" })).json(), []);

  await app.inject({ method: "PATCH", url: "/api/settings", payload: payloadFor(rootA) });
  assert.equal(
    (await app.inject({ method: "GET", url: "/api/requirements" })).json()[0].key,
    "REQ-A",
  );
});
```

- [ ] **Step 2: 运行设置 API 测试并确认仍返回重启语义**

Run: `node --test test/workbench-settings-api.test.mjs`

Expected: FAIL，活动目录仍为启动目录或 B 中仍可看到 A 的数据库内容。

- [ ] **Step 3: 用 Context Manager 替换启动时固定资源**

`buildServer()` 首先调用 `createWorkbenchContext()`，随后只保留：

```ts
const contexts = new WorkbenchContextManager(initialContext, createWorkbenchContext);
app.decorate("workbench", { contexts, bootstrapToken });
```

每个同步读路由在开头使用 `const { db } = contexts.current()`；每个可能修改数据库、文件或创建 Job 的路由使用 `const context = contexts.forWrite()` 并从该对象捕获 `db/queue/parent/reportsDirectory`，禁止在一个异步操作中多次读取 active 引用。

- [ ] **Step 4: 实现设置校验、默认目录联动和原子保存**

```ts
const parentChanged = path.resolve(parentFolder) !== contexts.current().parent;
const oldDefaultCatalog = path.join(current.parentFolder, "repos.yaml");
const catalogFile =
  parentChanged && path.resolve(requestedCatalog) === path.resolve(oldDefaultCatalog)
    ? path.join(parentFolder, "repos.yaml")
    : path.resolve(requestedCatalog);

if (parentChanged) {
  await contexts.switchTo(nextSettings, (value) => saveWorkbenchSettings(settingsFile, value));
} else {
  saveWorkbenchSettings(settingsFile, nextSettings);
  contexts.current().reindex();
}
```

`settingsResponse()` 必须从 `contexts.current().parent` 推导 `activeParent` 和所有 `.workbench` 路径，并固定返回 `restartRequired: false`。`WorkbenchSwitchingError` 映射为 HTTP `409` 和 `{ code: "WORKBENCH_SWITCHING", error: "工作台正在切换，请稍后重试" }`。

- [ ] **Step 5: 保证关闭、Health、目录选择器和文件监听使用活动上下文**

`GET /api/health` 返回 `contexts.current().parent`；目录选择器缺省路径使用活动 parent；`onClose` 只调用一次 `contexts.close()`。监听器由各 `WorkbenchContext` 自己创建并在切换或关闭时释放。

- [ ] **Step 6: 运行设置与主 API 集成测试**

Run: `node --test test/workbench-settings-api.test.mjs test/workbench-api.test.mjs`

Expected: PASS，A/B 数据隔离、切回恢复、现有需求与版本流程均保持正常。

### Task 3: 设置页无感切换反馈与全量查询刷新

**Files:**

- Modify: `apps/web/src/App.tsx`
- Modify: `apps/web/src/styles.css`
- Modify: `test/workbench-web-query.test.mjs`

**Interfaces:**

- Consumes: `PATCH /api/settings` 返回的新活动设置。
- Produces: 根目录切换中的明确状态、成功后的全业务 Query 失效、失败后保留表单输入。

- [ ] **Step 1: 扩展静态前端测试，要求全业务查询失效且不再显示重启提示**

```js
assert.match(source, /WORKBENCH_QUERY_ROOTS/);
for (const key of [
  "workspaces",
  "workspace",
  "requirements",
  "requirement",
  "versions",
  "version",
  "repositories",
  "repository",
]) {
  assert.match(source, new RegExp(`"${key}"`));
}
assert.doesNotMatch(source, /根目录将在重启后生效/);
assert.match(source, /正在切换工作台/);
```

- [ ] **Step 2: 运行前端查询测试并确认失败**

Run: `node --test test/workbench-web-query.test.mjs`

Expected: FAIL，因为当前只失效 Workspace 和仓库查询且仍渲染重启提示。

- [ ] **Step 3: 增加统一的业务查询失效函数**

```ts
const WORKBENCH_QUERY_ROOTS = new Set([
  "workspaces",
  "workspace",
  "requirements",
  "requirement",
  "versions",
  "version",
  "repositories",
  "repository",
]);

async function invalidateWorkbenchQueries(client: QueryClient): Promise<void> {
  await client.invalidateQueries({
    predicate: ({ queryKey }) => WORKBENCH_QUERY_ROOTS.has(String(queryKey[0])),
  });
}
```

设置保存成功后先 `setQueryData(["settings"], settings)`，再等待 `invalidateWorkbenchQueries(client)`。Job 查询不跨工作台迁移，不加入刷新集合。

- [ ] **Step 4: 将设置表单改成受控路径状态并完善切换反馈**

父目录变化且仓库目录仍等于旧默认 `<oldRoot>/repos.yaml` 时，自动更新为 `<newRoot>/repos.yaml`；自定义 catalog 路径保持不变。提交期间禁用路径与保存控件，按钮显示“正在切换工作台”，成功文案显示“已切换到新的工作台”，失败时保留当前输入并展示 API 错误。删除 restart banner。

- [ ] **Step 5: 添加简约的切换状态样式**

在现有 CSS Variables 体系内为保存栏增加轻量 loading indicator，只使用边框、透明度和旋转动画，不增加遮罩、渐变或新的色彩体系；移动端保持输入框与目录按钮为一个组件。

- [ ] **Step 6: 运行前端定向测试**

Run: `node --test test/workbench-web-query.test.mjs test/workbench-directory-picker.test.mjs`

Expected: PASS，查询刷新和现有目录选择器行为同时保留。

### Task 4: 文档与完整验收

**Files:**

- Modify: `docs/web-workbench.md`
- Test: `test/workbench-context.test.mjs`
- Test: `test/workbench-settings-api.test.mjs`
- Test: `test/workbench-web-query.test.mjs`

**Interfaces:**

- Consumes: Tasks 1-3 的最终行为。
- Produces: 用户可见的路径语义、切换失败语义和兼容说明。

- [ ] **Step 1: 更新运行与数据目录文档**

- [ ] **Step 2: 运行类型检查**

Run: `npm run typecheck`

Expected: PASS，无 TypeScript 错误。

- [ ] **Step 3: 运行生产构建**

Run: `npm run build`

Expected: PASS，Web、app-server 和共享 packages 均成功构建。

- [ ] **Step 4: 运行完整测试基线**

Run: `npm test`

Expected: PASS，原有测试和新增热切换测试全部通过。

- [ ] **Step 5: 手工验收真实 Web 流程**

启动两个临时根目录 A/B，在设置页从 A 切到 B，确认 URL 与端口不变、B 初始为空；创建 B 数据后切回 A，确认 A 数据恢复；制造无效 catalog 路径，确认页面显示错误且 A 仍可读写。
