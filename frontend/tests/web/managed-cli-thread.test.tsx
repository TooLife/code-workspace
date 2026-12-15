import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { ChatActionCard } from "../../src/api/chat.ts";
import type { ManagedCliRun } from "../../src/api/local.ts";
import { ManagedCliThreadView } from "../../src/components/ManagedCliThreadView.tsx";
import { ChatActionCardView } from "../../src/pages/chat/ChatActionCard.tsx";

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeCompletedTier1Run(overrides: Partial<ManagedCliRun> = {}): ManagedCliRun {
  return {
    runId: "cli-run-1",
    threadId: "cli-run-1",
    turnIndex: 1,
    workspaceId: "ws-1",
    tool: "claudecode-cli",
    tier: "tier1",
    permissionMode: "edit",
    cwd: "/work/cw-demo",
    prompt: "修复计算模块并补单测",
    commandPreview: "claude -p ... --output-format stream-json --permission-mode acceptEdits",
    resumeMode: "fresh",
    externalSessionId: "11111111-2222-3333-4444-555555555555",
    model: "claude-sonnet-4-6",
    status: "succeeded",
    exitCode: 0,
    signal: null,
    startedAt: "2026-12-13T07:00:00.000Z",
    finishedAt: "2026-12-13T07:00:12.000Z",
    durationMs: 12000,
    output: "[tool] Edit · app-repo/calc.ts\n已完成修改",
    events: [
      {
        seq: 1,
        timestamp: "2026-12-13T07:00:01.000Z",
        kind: "session_init",
        summary: "会话已建立（claude-sonnet-4-6）",
        sessionId: "11111111-2222-3333-4444-555555555555",
        model: "claude-sonnet-4-6",
      },
      {
        seq: 2,
        timestamp: "2026-12-13T07:00:03.000Z",
        kind: "tool_use",
        toolName: "Edit",
        filePath: "app-repo/calc.ts",
        summary: "Edit · app-repo/calc.ts",
      },
      {
        seq: 3,
        timestamp: "2026-12-13T07:00:12.000Z",
        kind: "result",
        summary: "已完成计算模块修复并新增单测",
      },
    ],
    finalSummary: "已完成计算模块修复并新增单测",
    usage: { inputTokens: 1200, outputTokens: 320, costUsd: 0.012 },
    acceptance: {
      collectedAt: "2026-12-13T07:00:12.500Z",
      hasChanges: true,
      totals: {
        scannedRepos: 1,
        changedRepos: 1,
        changedFiles: 1,
        insertions: 4,
        deletions: 1,
        newCommits: 0,
      },
      repos: [
        {
          repositoryId: "repo-1",
          alias: "app-repo",
          folderPath: "/work/cw-demo/app-repo",
          branch: "feat/calc",
          headBefore: "abc1234",
          headAfter: "abc1234",
          newCommits: [],
          insertions: 4,
          deletions: 1,
          files: [
            {
              path: "calc.ts",
              status: "M",
              insertions: 4,
              deletions: 1,
              patch:
                "--- a/calc.ts\n+++ b/calc.ts\n@@ -1 +1 @@\n-return a + b\n+return Number(a) + Number(b)",
            },
          ],
        },
      ],
      requirement: {
        id: "req-1",
        key: "#42001",
        title: "计算模块增强",
        acceptanceItems: [{ content: "add 支持数值兜底", checked: false }],
      },
    },
    ...overrides,
  };
}

function renderWithClient(ui: React.ReactElement) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <MemoryRouter>
      <QueryClientProvider client={client}>{ui}</QueryClientProvider>
    </MemoryRouter>,
  );
}

describe("ManagedCliThreadView 与 /chat 原位托管卡片", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("渲染结构化执行轨迹、展开 Git Diff 验收，并支持多轮原生续聊与 auto 高危提示", async () => {
    const run1 = makeCompletedTier1Run();
    let followUpBody: Record<string, unknown> | null = null;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/local/cli-runs/cli-run-1/thread")) {
        return jsonResponse({ threadId: "cli-run-1", items: [run1] });
      }
      if (url.endsWith("/local/workspaces/ws-1/cli-runs") && init?.method === "POST") {
        followUpBody = JSON.parse(String(init.body || "{}")) as Record<string, unknown>;
        return jsonResponse(
          {
            run: makeCompletedTier1Run({
              runId: "cli-run-2",
              parentRunId: "cli-run-1",
              turnIndex: 2,
              prompt: String(followUpBody.prompt || ""),
              permissionMode: (followUpBody.permissionMode as "auto") || "edit",
              resumeMode: "native",
              resumedFromSessionId: run1.externalSessionId,
            }),
          },
          202,
        );
      }
      return jsonResponse({ items: [] });
    });

    renderWithClient(<ManagedCliThreadView workspaceId="ws-1" rootRunId="cli-run-1" />);

    expect(await screen.findByText("Claude Code CLI")).toBeTruthy();
    expect(screen.getByText("编辑 edit")).toBeTruthy();
    expect(screen.getByText("claude-sonnet-4-6")).toBeTruthy();
    expect(screen.getByText(/Edit · app-repo\/calc\.ts/)).toBeTruthy();
    expect(screen.getByText("代码变更验收")).toBeTruthy();
    expect(screen.getByText("calc.ts")).toBeTruthy();

    // Expand file diff inline
    fireEvent.click(screen.getByRole("button", { name: "查看文件 Diff：calc.ts" }));
    expect(screen.getByText(/\+return Number\(a\) \+ Number\(b\)/)).toBeTruthy();

    // Switch permission mode to auto -> explicit high-risk warning appears
    fireEvent.change(screen.getByLabelText("追问权限档位"), { target: { value: "auto" } });
    expect(screen.getByText(/高危提示：全自动高权限/)).toBeTruthy();

    // Send multi-turn follow-up -> posts resumeRunId
    fireEvent.change(screen.getByLabelText("多轮追问指令"), {
      target: { value: "再补充负数边界测试" },
    });
    fireEvent.click(screen.getByRole("button", { name: /继续追问/ }));

    await waitFor(() => {
      expect(followUpBody).toEqual(
        expect.objectContaining({
          tool: "claudecode-cli",
          prompt: "再补充负数边界测试",
          permissionMode: "auto",
          resumeRunId: "cli-run-1",
        }),
      );
    });
  });

  it("/chat 确认卡片在 open_workspace_tool(managed) 执行成功后原位展开托管流式与 Diff 验收", async () => {
    const run1 = makeCompletedTier1Run();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/local/cli-runs/cli-run-1/thread")) {
        return jsonResponse({ threadId: "cli-run-1", items: [run1] });
      }
      return jsonResponse({ items: [] });
    });

    const card: ChatActionCard = {
      id: "card-cli-1",
      session_id: "sess-chat-1",
      message_id: "msg-1",
      intent: "open_workspace_tool",
      title: "用 Claude Code 终端 后台托管运行 cw-demo",
      status: "succeeded",
      payload: {
        workspace_id: "ws-1",
        workspace_slug: "cw-demo",
        ide: "claudecode-cli",
        run_mode: "managed",
        permission_mode: "edit",
        write_handoff_brief: true,
      },
      preview: {
        workspace_slug: "cw-demo",
        directory: "/work/cw-demo",
      },
      result: {
        workspace_id: "ws-1",
        workspace_slug: "cw-demo",
        ide: "claudecode-cli",
        run_mode: "managed",
        permission_mode: "edit",
        tier: "tier1",
        run_id: "cli-run-1",
        thread_id: "cli-run-1",
      },
      error_message: "",
      created_at: "2026-12-13T07:00:00.000Z",
      updated_at: "2026-12-13T07:00:01.000Z",
    };

    renderWithClient(<ChatActionCardView card={card} />);
    expect(await screen.findByLabelText("托管编码运行线程与验收闭环")).toBeTruthy();
    expect(screen.getByText("代码变更验收")).toBeTruthy();
    expect(screen.getAllByText("已完成计算模块修复并新增单测").length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: "复制 Markdown" })).toBeTruthy();
  });

  it("失败时展示友好归因与一键切换 CLI 引擎重跑，并支持 Markdown 方案渲染", async () => {
    const failedRun = makeCompletedTier1Run({
      runId: "cli-fail-1",
      threadId: "cli-fail-1",
      tool: "cursor-cli",
      permissionMode: "plan",
      status: "failed",
      exitCode: 1,
      externalSessionId: undefined,
      events: [],
      finalSummary: "## 研发方案\n\n- 步骤一：同步 00 分类到 000 分类",
      error: "Cursor CLI 未登录或凭据已过期：请先在终端执行 `agent login`",
      acceptance: {
        collectedAt: "2026-12-13T07:00:12.500Z",
        hasChanges: false,
        totals: {
          scannedRepos: 1,
          changedRepos: 0,
          changedFiles: 0,
          insertions: 0,
          deletions: 0,
          newCommits: 0,
          untouchedPreexistingFiles: 2,
        },
        repos: [],
      },
    });
    let retryBody: Record<string, unknown> | null = null;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/local/cli-runs/cli-fail-1/thread")) {
        return jsonResponse({ threadId: "cli-fail-1", items: [failedRun] });
      }
      if (url.endsWith("/local/workspaces/ws-1/cli-runs") && init?.method === "POST") {
        retryBody = JSON.parse(String(init.body || "{}")) as Record<string, unknown>;
        return jsonResponse(
          {
            run: makeCompletedTier1Run({
              runId: "cli-retry-2",
              turnIndex: 2,
              tool: "claudecode-cli",
            }),
          },
          202,
        );
      }
      return jsonResponse({ items: [] });
    });

    renderWithClient(<ManagedCliThreadView workspaceId="ws-1" rootRunId="cli-fail-1" />);
    expect(await screen.findByRole("heading", { name: "研发方案" })).toBeTruthy();
    expect(screen.getByLabelText("切换 CLI 引擎重跑本轮")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "用所选引擎重跑" }));

    await waitFor(() => {
      expect(retryBody).toEqual(
        expect.objectContaining({
          tool: "claudecode-cli",
          prompt: failedRun.prompt,
          permissionMode: "plan",
          resumeRunId: "cli-fail-1",
        }),
      );
    });
  });

  it("验收栏支持一键交接当前托管会话到桌面 App，且 GUI 打开卡片仅展示剪贴板提示不触发 Cursor Deeplink", async () => {
    const run1 = makeCompletedTier1Run();
    let handoffCalled = false;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/local/cli-runs/cli-run-1/thread")) {
        return jsonResponse({ threadId: "cli-run-1", items: [run1] });
      }
      if (url.endsWith("/local/settings")) {
        return jsonResponse({
          root: "/work",
          tools: {},
          toolAvailability: {
            claude: true,
            "cursor-agent": true,
            vscode: true,
            "grok-build": false,
            "grok-cli": false,
            codex: false,
          },
        });
      }
      if (url.endsWith("/local/cli-runs/cli-run-1/handoff-gui") && init?.method === "POST") {
        handoffCalled = true;
        return jsonResponse({
          opened: true,
          mode: "session_resume",
          tool: "claude",
          label: "Claude Code App",
          target: "claude://resume?session=11111111-2222-3333-4444-555555555555",
        });
      }
      return jsonResponse({ items: [] });
    });

    renderWithClient(<ManagedCliThreadView workspaceId="ws-1" rootRunId="cli-run-1" />);
    const handoffBtn = await screen.findByRole("button", { name: "在 Claude App 继续对话" });
    fireEvent.click(handoffBtn);
    await waitFor(() => expect(handoffCalled).toBe(true));
    expect(await screen.findByText("已在 Claude Code App 中恢复当前会话继续对话")).toBeTruthy();

    // 验收操作栏快捷 IDE 按钮按本机可用性排序：可用在前，未安装的 Grok Build 置灰禁用在后
    await waitFor(() => {
      const grokBtn = screen.getByRole("button", { name: "Grok Build" }) as HTMLButtonElement;
      expect(grokBtn.disabled).toBe(true);
      expect(grokBtn.classList.contains("is-unavailable")).toBe(true);
    });
    const actionButtons = Array.from(
      document.querySelectorAll(".cli-acceptance-actions button"),
    ).map((el) => el.textContent?.trim());
    expect(actionButtons.slice(1)).toEqual(["Cursor Agent", "VS Code", "Grok Build"]);

    const guiCard: ChatActionCard = {
      id: "card-gui-1",
      session_id: "sess-chat-1",
      message_id: "msg-2",
      intent: "open_workspace_tool",
      title: "用 Cursor Agent 打开 cw-demo",
      status: "pending",
      payload: {
        workspace_id: "ws-1",
        workspace_slug: "cw-demo",
        ide: "cursor-agent",
        run_mode: "interactive",
        write_handoff_brief: true,
      },
      preview: {
        workspace_slug: "cw-demo",
        directory: "/work/cw-demo",
      },
      result: {},
      error_message: "",
      created_at: "2026-12-13T07:00:00.000Z",
      updated_at: "2026-12-13T07:00:01.000Z",
    };

    renderWithClient(<ChatActionCardView card={guiCard} />);
    expect(screen.queryByText(/Cursor Deeplink/)).toBeNull();
    const ideSelect = await screen.findByLabelText("打开工具");
    await waitFor(() => {
      const options = Array.from(ideSelect.querySelectorAll("option")) as HTMLOptionElement[];
      expect(options[0].value).toBe("cursor-agent");
      expect(options[0].disabled).toBe(false);
      const grokOption = options.find((opt) => opt.value === "grok-build")!;
      expect(grokOption.disabled).toBe(true);
      expect(grokOption.textContent).toContain("本机未安装");
      expect(options.indexOf(grokOption)).toBeGreaterThan(
        options.findIndex((opt) => opt.value === "vscode"),
      );
    });
  });
});
