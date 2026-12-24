Object.defineProperty(window, "matchMedia", {
  writable: true,
  value: (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  }),
});

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import type { ChatActionCard } from "../../src/api/chat.ts";
import { AppShell } from "../../src/components/AppShell.tsx";
import { ChatActionCardView } from "../../src/pages/chat/ChatActionCard.tsx";
import { SettingsPage } from "../../src/pages/settings/SettingsPage.tsx";

function json(body: unknown) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => "application/json" },
    json: async () => body,
  };
}

const SAMPLE_UPDATE_STATUS = {
  bootId: "boot-1",
  repo: "TooLife/code-workspace",
  currentVersion: "0.1.93",
  currentCommit: "58ddbe3",
  currentBranch: "main",
  checkState: "available",
  hasUpdate: true,
  noReleases: false,
  lastCheckedAt: "2026-12-23T04:00:00Z",
  checkError: "",
  latestRelease: {
    tagName: "v0.2.0",
    version: "0.2.0",
    name: "v0.2.0",
    body: "### 新增\n- 支持 GitHub 自更新与 `/upgrade`",
    htmlUrl: "https://github.com/TooLife/code-workspace/releases/tag/v0.2.0",
    publishedAt: "2026-12-23T03:00:00Z",
    targetCommitish: "main",
  },
  preflight: {
    canAutoUpdate: true,
    isGitRepo: true,
    repoRoot: "/tmp/cwm",
    currentVersion: "0.1.93",
    currentCommit: "58ddbe3",
    currentBranch: "main",
    gitRemote: "github",
    gitRemoteUrl: "https://github.com/TooLife/code-workspace.git",
    restartMode: "launcher",
    blockers: [],
    warnings: [],
  },
  activeTasks: { chatTurns: 0, skillJobs: 0, managedCliRuns: 0, total: 0 },
  backend: {
    reachable: true,
    mode: "local_source",
    version: "0.1.93",
    commit: "58ddbe3",
    pid: 1234,
    repoRoot: "/tmp/cwm",
    startedAt: "2026-12-23T02:00:00Z",
    alembicCurrent: "0015",
    alembicHead: "0015",
    schemaStatus: "up_to_date",
    versionMismatch: false,
    willSyncBackend: true,
    upgradeHint: "检测到同机源码后端，可协同升级并迁移。",
  },
  job: null,
  settings: { autoCheck: true, checkIntervalMinutes: 30, ignoredVersion: "" },
};

test("侧边栏发现新版本时亮起更新标识，点击打开升级弹窗展示表结构变更并可一键触发更新", async () => {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const target = String(url);
      calls.push(`${init?.method || "GET"} ${target}`);
      if (target === "/local/update/status") {
        return json(SAMPLE_UPDATE_STATUS);
      }
      if (target === "/local/update/plan" && init?.method === "POST") {
        return json({
          targetTag: "v0.2.0",
          targetVersion: "0.2.0",
          currentVersion: "0.1.93",
          currentCommit: "58ddbe3",
          release: SAMPLE_UPDATE_STATUS.latestRelease,
          preflight: SAMPLE_UPDATE_STATUS.preflight,
          backend: SAMPLE_UPDATE_STATUS.backend,
          activeTasks: SAMPLE_UPDATE_STATUS.activeTasks,
          diff: {
            targetTag: "v0.2.0",
            targetCommit: "9999999",
            changedFilesCount: 12,
            lockfileChanged: false,
            backendChanged: true,
            uvLockChanged: false,
            migrations: [
              {
                file: "backend/alembic/versions/0016_add_flag.py",
                revision: "0016",
                summary: "Add feature flag column",
                destructiveOps: [],
                riskLevel: "normal",
              },
            ],
            hasDestructiveMigration: false,
          },
          branchDiverged: false,
          needsOfflineHandoff: false,
          canProceed: true,
          blockers: [],
          warnings: [],
        });
      }
      if (target === "/local/update/install" && init?.method === "POST") {
        return json({
          jobId: "job-1",
          job: {
            jobId: "job-1",
            stage: "updating_code",
            targetTag: "v0.2.0",
            targetVersion: "0.2.0",
            fromVersion: "0.1.93",
            previousHead: "58ddbe3",
            previousBranch: "main",
            targetCommit: "9999999",
            startedAt: "2026-12-23T04:01:00Z",
            error: "",
            rolledBack: false,
            syncBackend: true,
            needsOfflineHandoff: false,
            appliedMigrations: [],
            previousBootId: "boot-1",
            logs: [
              {
                at: "2026-12-23T04:01:00Z",
                stage: "updating_code",
                level: "info",
                message: "正在更新代码…",
              },
            ],
          },
        });
      }
      if (target === "/local/settings") {
        return json({
          root: "/tmp/work",
          ai: { baseUrl: "https://llm.test", model: "demo", apiKeySet: true },
        });
      }
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/chat"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <AppShell>
                <div>主内容</div>
              </AppShell>
            }
          />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  fireEvent.click(screen.getByRole("button", { name: "打开叠层菜单" }));
  const trigger = await screen.findByRole("button", {
    name: /发现新版本 v0\.2\.0，点击自动安装并重启/,
  });
  expect(trigger).toBeTruthy();

  fireEvent.click(trigger);
  expect(await screen.findByText(/本次升级包含 1 个 Alembic 表结构变更脚本/)).toBeTruthy();
  expect(screen.getByText("Add feature flag column")).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "立即安装并重启" }));
  await waitFor(() => {
    expect(calls).toContain("POST /local/update/install");
    expect(screen.getByText("切换本机仓库代码")).toBeTruthy();
  });

  vi.unstubAllGlobals();
});

test("Chat system_upgrade 确认卡片展示高危表结构变更并要求远程模式勾选风险确认", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => json({ items: [], total: 0, page: 1, page_size: 100 })),
  );

  const card: ChatActionCard = {
    id: "card-upg-1",
    session_id: "s1",
    message_id: "m1",
    intent: "system_upgrade",
    title: "系统升级：v0.1.93 → v0.2.0",
    status: "pending",
    payload: {
      target_tag: "v0.2.0",
      sync_backend: false,
      force_cancel_active_tasks: false,
      confirm_remote_schema: false,
    },
    preview: {
      from_version: "0.1.93",
      target_tag: "v0.2.0",
      target_version: "0.2.0",
      target_commit: "9999999",
      changed_files_count: 8,
      lockfile_changed: false,
      backend_changed: true,
      backend_mode: "remote",
      backend_upgrade_hint: "远程后端需独立执行 make migrate",
      requires_remote_schema_ack: true,
      has_destructive_migration: true,
      migrations: [
        {
          file: "backend/alembic/versions/0017_drop_old.py",
          revision: "0017",
          summary: "Drop legacy column",
          destructiveOps: ["drop_column（删除字段）"],
          riskLevel: "destructive",
        },
      ],
      active_tasks: { chatTurns: 0, skillJobs: 0, managedCliRuns: 0, total: 0 },
    },
    result: {},
    error_message: "",
    created_at: "2026-12-23T04:00:00Z",
    updated_at: "2026-12-23T04:00:00Z",
  };

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ChatActionCardView card={card} />
      </MemoryRouter>
    </QueryClientProvider>,
  );

  expect(screen.getByText(/包含 1 个数据库表结构迁移（Alembic） · 含高危 DDL/)).toBeTruthy();
  const submitBtn = screen.getByRole("button", { name: "确认安装并重启" }) as HTMLButtonElement;
  expect(submitBtn.disabled).toBe(true);

  fireEvent.click(
    screen.getByRole("checkbox", { name: /远程\/容器服务端需独立执行 make migrate/ }),
  );
  expect(submitBtn.disabled).toBe(false);

  vi.unstubAllGlobals();
});

test("设置页系统更新面板展示版本、Alembic 状态并支持手动检查更新", async () => {
  let checkCalled = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const target = String(url);
      if (target === "/local/update/status") {
        return json({
          ...SAMPLE_UPDATE_STATUS,
          hasUpdate: false,
          latestRelease: null,
          noReleases: true,
        });
      }
      if (target === "/local/update/check" && init?.method === "POST") {
        checkCalled = true;
        return json(SAMPLE_UPDATE_STATUS);
      }
      if (target === "/local/settings") {
        return json({
          root: "/tmp/work",
          ai: { baseUrl: "https://llm.test", model: "demo", apiKeySet: true },
        });
      }
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/settings#settings-system-update"]}>
        <SettingsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );

  expect(await screen.findByText("本机客户端版本")).toBeTruthy();
  expect(screen.getByText(/Alembic 0015\/0015/)).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "检查更新" }));
  await waitFor(() => {
    expect(checkCalled).toBe(true);
    expect(screen.getByRole("button", { name: /更新至 v0\.2\.0/ })).toBeTruthy();
  });

  vi.unstubAllGlobals();
});
