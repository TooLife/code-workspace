import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { ManagedCliRun } from "../../src/api/local.ts";
import { ManagedCliThreadView } from "../../src/components/ManagedCliThreadView.tsx";

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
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

function makeRunningRichTurn(): ManagedCliRun {
  return {
    runId: "run-2",
    threadId: "run-1",
    parentRunId: "run-1",
    turnIndex: 2,
    workspaceId: "ws-1",
    tool: "claudecode-cli",
    tier: "tier1",
    permissionMode: "plan",
    cwd: "/work/cw-34452",
    prompt: "以只读 plan 模式分析 supply-goods-ms 中「商品定义-批量调整」功能的现有实现",
    commandPreview: "claude -p 请先阅读当前工作目录根下的 .cwm-handoff.md ...",
    resumeMode: "fallback_handoff",
    resumeFallbackReason: "上一轮未捕获外部会话 ID，已附带上一轮摘要与交接简报开启新会话",
    model: "deepseek-v4.1-flash",
    externalSessionId: "84705964-aaaa-bbbb-cccc-dddddddddddd",
    status: "running",
    exitCode: null,
    signal: null,
    startedAt: "2026-12-13T14:00:00.000Z",
    output: "[tool] Read · GoodsBatchAdjustController.java\n",
    usage: { inputTokens: 75410, outputTokens: 320 },
    events: [
      {
        seq: 1,
        timestamp: "2026-12-13T14:00:01.000Z",
        kind: "session_init",
        summary: "会话已建立（deepseek-v4.1-flash）",
      },
      {
        seq: 2,
        timestamp: "2026-12-13T14:00:02.000Z",
        kind: "thinking",
        summary: "先从 Controller 层定位入口再追到实体表名",
        detail: "先从 Controller 层定位入口，再顺着 Service 和 Entity 核对实际表结构与事务边界。",
      },
      {
        seq: 3,
        timestamp: "2026-12-13T14:00:03.000Z",
        kind: "tool_use",
        toolId: "tool-1",
        toolName: "Read",
        filePath: "GoodsBatchAdjustController.java",
        summary: "Read · GoodsBatchAdjustController.java",
        detail: "GoodsBatchAdjustController.java",
      },
      {
        seq: 4,
        timestamp: "2026-12-13T14:00:04.000Z",
        kind: "tool_result",
        toolId: "tool-1",
        summary: "1 package com.pagoda.sgoods.controller; 2 import java.util.List;",
        detail: "1 package com.pagoda.sgoods.controller;\n2 import java.util.List;",
        isError: false,
      },
      {
        seq: 5,
        timestamp: "2026-12-13T14:00:05.000Z",
        kind: "tool_use",
        toolId: "tool-2",
        toolName: "Bash",
        summary: "Bash · rg @Table BasGoodsUnit.java",
        detail: "rg @Table BasGoodsUnit.java",
      },
      {
        seq: 6,
        timestamp: "2026-12-13T14:00:06.000Z",
        kind: "tool_result",
        toolId: "tool-2",
        summary: "工具执行失败：Exit code 1",
        detail: "Exit code 1: rg flag mismatch",
        isError: true,
      },
      {
        seq: 7,
        timestamp: "2026-12-13T14:00:07.000Z",
        kind: "assistant_text",
        summary: "实体用 @javax.persistence.Table。让我查实际表名并连库核实",
        detail:
          "实体用 `@javax.persistence.Table` 映射 `bas_goods`。接下来核实关联表名并检查批量落库逻辑。",
      },
      {
        seq: 8,
        timestamp: "2026-12-13T14:00:08.000Z",
        kind: "tool_use",
        toolId: "tool-3",
        toolName: "Bash",
        summary: "Bash · 核对 bas_goodsvar 索引与更新 SQL",
        detail: "核对 bas_goodsvar 索引与更新 SQL",
      },
    ],
  };
}

describe("方案 A：托管 Agent 叙事时间线与信息减法", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("运行中以思路与阶段进展为主线，归组折叠工具结果、隐藏内部噪音，并在底栏保持静默态", async () => {
    const failedTurn1: ManagedCliRun = {
      ...makeRunningRichTurn(),
      runId: "run-1",
      parentRunId: undefined,
      turnIndex: 1,
      status: "failed",
      resumeMode: "fresh",
      resumeFallbackReason: undefined,
      events: [],
      error: "上游流中断",
    };
    const runningTurn2 = makeRunningRichTurn();

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/local/cli-runs/run-1/thread")) {
        return jsonResponse({ threadId: "run-1", items: [failedTurn1, runningTurn2] });
      }
      if (url.includes("/stream")) {
        return new Response("", { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      return jsonResponse({ items: [] });
    });

    renderWithClient(<ManagedCliThreadView workspaceId="ws-1" rootRunId="run-1" />);

    const root = await screen.findByLabelText("托管编码运行线程与验收闭环");

    // 1. 不再暴露内部协议术语、裸露命令前缀和重复的黄色接力横幅
    expect(within(root).queryByText("Tier 1 结构化流式")).toBeNull();
    expect(root.textContent).not.toContain("claude -p 请先阅读当前工作目录根下的 .cwm-handoff.md");
    expect(within(root).queryByText(/上一轮未捕获外部会话 ID/)).toBeNull();
    expect(within(root).getByText("简报接力")).toBeTruthy();

    // 2. 思路与阶段进展以完整可读内容直接展示，不被截断或淹没在原始 stdout 中
    expect(within(root).getByText(/接下来核实关联表名并检查批量落库逻辑/)).toBeTruthy();
    expect(within(root).getByText(/先从 Controller 层定位入口/)).toBeTruthy();

    // 3. 连续 tool_use + tool_result 已配对归组折叠，默认不刷屏原始文件内容 stdout
    expect(root.textContent).not.toContain("1 package com.pagoda.sgoods.controller;");
    const groupBtn = within(root).getByRole("button", { name: /2 次工具/ });
    fireEvent.click(groupBtn);
    expect(within(root).getByText(/GoodsBatchAdjustController\.java/)).toBeTruthy();

    // 4. 运行中当前活跃动作单行展示，且底部不再显示臃肿的禁用追问输入框
    expect(within(root).getByText(/正在执行/)).toBeTruthy();
    expect(within(root).queryByLabelText("多轮追问指令")).toBeNull();
  });

  it("完成后自动收拢执行过程并突出最终结论，同时对重复的末条阶段回复去重", async () => {
    const finalMd = "## 最终分析结论\n\n入口为 `GoodsBatchAdjustController#batchAdjust`。";
    const completedRun: ManagedCliRun = {
      ...makeRunningRichTurn(),
      runId: "run-done",
      threadId: "run-done",
      turnIndex: 1,
      status: "succeeded",
      resumeMode: "fresh",
      resumeFallbackReason: undefined,
      durationMs: 144000,
      finalSummary: finalMd,
      events: [
        ...makeRunningRichTurn().events.slice(0, 7),
        {
          seq: 8,
          timestamp: "2026-12-13T14:02:24.000Z",
          kind: "assistant_text",
          summary: "最终分析结论 入口为 GoodsBatchAdjustController#batchAdjust",
          detail: finalMd,
        },
        {
          seq: 9,
          timestamp: "2026-12-13T14:02:24.000Z",
          kind: "result",
          summary: "最终分析结论 入口为 GoodsBatchAdjustController#batchAdjust",
          detail: finalMd,
        },
      ],
    };

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/local/cli-runs/run-done/thread")) {
        return jsonResponse({ threadId: "run-done", items: [completedRun] });
      }
      return jsonResponse({ items: [] });
    });

    renderWithClient(<ManagedCliThreadView workspaceId="ws-1" rootRunId="run-done" />);

    const root = await screen.findByLabelText("托管编码运行线程与验收闭环");

    // 1. 最终结论直接处于主视野
    expect(within(root).getByRole("heading", { name: "最终分析结论" })).toBeTruthy();

    // 2. 过程默认折叠为一条汇总触发条，点击后可展开查看中间思路且末条与最终结论不重复
    const processToggle = within(root).getByRole("button", { name: /展开过程|已思考并执行/ });
    expect(processToggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(processToggle);
    expect(processToggle.getAttribute("aria-expanded")).toBe("true");
    expect(within(root).getByText(/接下来核实关联表名并检查批量落库逻辑/)).toBeTruthy();
    expect(within(root).getAllByRole("heading", { name: "最终分析结论" })).toHaveLength(1);

    // 3. 完成后底部恢复单行追问输入
    expect(within(root).getByLabelText("多轮追问指令")).toBeTruthy();
  });
});
