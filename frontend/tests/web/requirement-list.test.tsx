import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { RequirementsPage } from "../../src/pages/requirements/RequirementsPage.tsx";
import { chooseUpcomingDay } from "./upcoming-day.ts";

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <RequirementsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

test("需求列表按编号和标题展示，并能新建", async () => {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method || "GET"} ${url} ${init?.body || ""}`);
      if (url === "/api/requirements/import" && init?.method === "POST") {
        return json({ created: 1, updated: 0, skipped: 0 });
      }
      if (url.split("?")[0] === "/api/requirements" && init?.method === "POST") {
        return json({
          id: "req-9",
          key: "REQ-105",
          title: "工作台",
          content_md: "说明",
          cancelled_at: null,
        });
      }
      if (String(url).includes("/acceptance-items")) {
        return json({
          id: "req-9",
          key: "REQ-105",
          title: "工作台",
          content_md: "说明",
          cancelled_at: null,
        });
      }
      if (url.split("?")[0] === "/api/requirements") {
        return json({
          items: [
            { id: "req-1", key: "33019", title: "准入", content_md: "", cancelled_at: null },
            {
              id: "req-2",
              key: "REQ-2",
              title: "结算",
              content_md: "",
              cancelled_at: "2026-01-01",
            },
            {
              id: "req-3",
              key: "REQ-3",
              title: "已随版本归档",
              content_md: "",
              cancelled_at: null,
            },
          ],
          total: 2,
          page: 1,
          page_size: 100,
        });
      }
      if (url.split("?")[0] === "/api/releases") {
        return json({
          items: [
            {
              id: "rel-9",
              name: "V9",
              notes_md: "",
              archived_at: "2026-12-01",
              requirement_ids: ["req-3"],
            },
            {
              id: "rel-open",
              name: "V1.9.20",
              notes_md: "",
              release_date: "2026-12-20",
              archived_at: null,
              requirement_ids: ["req-1"],
            },
          ],
          total: 1,
          page: 1,
          page_size: 100,
        });
      }
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );
  renderPage();
  expect(await screen.findByRole("link", { name: "33019" })).toBeTruthy();
  expect(screen.queryByText("已取消")).toBeNull();
  expect(screen.queryByText("结算")).toBeNull();
  expect(screen.getAllByText("· 0 仓库").length).toBeGreaterThan(0);
  expect(screen.getByRole("button", { name: /2026-12-20/ })).toBeTruthy();
  expect(screen.queryByText("已随版本归档")).toBeNull();
  fireEvent.change(screen.getByLabelText("搜索需求"), { target: { value: "不存在关键词" } });
  expect(screen.queryByRole("link", { name: "33019" })).toBeNull();
  fireEvent.change(screen.getByLabelText("搜索需求"), { target: { value: "2026-12-20" } });
  expect(screen.getByRole("link", { name: "33019" })).toBeTruthy();
  fireEvent.change(screen.getByLabelText("搜索需求"), { target: { value: "" } });
  fireEvent.click(screen.getByRole("button", { name: "新建需求" }));
  fireEvent.change(screen.getByLabelText("需求编号"), { target: { value: "REQ-105" } });
  fireEvent.change(screen.getByLabelText("标题"), { target: { value: "工作台" } });
  fireEvent.change(screen.getByLabelText("需求内容"), { target: { value: "说明" } });
  fireEvent.change(screen.getByLabelText("验收项"), { target: { value: "可以打开" } });
  fireEvent.click(screen.getByRole("button", { name: "创建" }));
  await waitFor(() => {
    expect(
      calls.some(
        (call) =>
          call.startsWith("POST /api/requirements ") &&
          call.includes("REQ-105") &&
          call.includes("说明"),
      ),
    ).toBe(true);
    expect(
      calls.some((call) => call.includes("/acceptance-items") && call.includes("可以打开")),
    ).toBe(true);
  });
  fireEvent.click(screen.getByRole("button", { name: "批量导入" }));
  fireEvent.change(screen.getByLabelText("粘贴需求"), { target: { value: "#31584\t询报价" } });
  fireEvent.click(screen.getByRole("button", { name: "识别并预览" }));
  expect(screen.getByText("识别 1 条，确认前可修改内容。")).toBeTruthy();
  expect(screen.getByText("新增")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "确认导入" }));
  await waitFor(() => {
    const posted = calls.find((call) => call.startsWith("POST /api/requirements/import"));
    expect(posted).toContain("#31584");
    expect(posted).toContain("询报价");
  });
  vi.unstubAllGlobals();
});

test("调整发布日期后提示需求排期已更新", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = String(url).split("?")[0];
      if (path === "/api/requirements/req-1/schedule-preview") {
        return json({ summary: "将安排至 2026-12-08", token: "schedule-token" });
      }
      if (path === "/api/requirements/req-1/schedule" && init?.method === "POST") {
        return json({
          id: "rel-open",
          name: "V1.9.20",
          release_date: "2026-12-08",
          requirement_ids: ["req-1"],
        });
      }
      if (path === "/api/requirements") {
        return json({
          items: [{ id: "req-1", key: "33019", title: "准入", content_md: "", cancelled_at: null }],
          total: 1,
          page: 1,
          page_size: 100,
        });
      }
      if (path === "/api/releases") {
        return json({
          items: [
            {
              id: "rel-open",
              name: "V1.9.20",
              notes_md: "",
              release_date: "2026-12-20",
              archived_at: null,
              requirement_ids: ["req-1"],
            },
          ],
          total: 1,
          page: 1,
          page_size: 100,
        });
      }
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );
  renderPage();
  fireEvent.click(await screen.findByRole("button", { name: /2026-12-20/ }));
  fireEvent.click(screen.getByLabelText("计划发布日期"));
  chooseUpcomingDay();
  fireEvent.click(screen.getByRole("button", { name: "预览排期" }));
  fireEvent.click(await screen.findByRole("button", { name: "确认排期" }));
  expect(await screen.findByText("需求排期已更新")).toBeTruthy();
  vi.unstubAllGlobals();
});

test("批量导入无编号行时自动生成短递增编号 D-xxx 并标为待补编号", async () => {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method || "GET"} ${url} ${init?.body || ""}`);
      const path = String(url).split("?")[0];
      if (path === "/api/requirements/next-draft-key") {
        return json({ key: "D-022", next_number: 22 });
      }
      if (path === "/api/requirements/import" && init?.method === "POST") {
        return json({ created: 2, updated: 0, skipped: 0 });
      }
      if (path === "/api/requirements") {
        return json({ items: [], total: 0, page: 1, page_size: 100 });
      }
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );
  renderPage();
  fireEvent.click(await screen.findByRole("button", { name: "批量导入" }));
  fireEvent.change(screen.getByLabelText("粘贴需求"), {
    target: { value: "待录入\t短号需求一\n短号需求二" },
  });
  await waitFor(() =>
    expect(calls.some((call) => call.includes("/api/requirements/next-draft-key"))).toBe(true),
  );
  fireEvent.click(screen.getByRole("button", { name: "识别并预览" }));
  expect((screen.getByLabelText("第 1 条编号") as HTMLInputElement).value).toBe("D-022");
  expect((screen.getByLabelText("第 2 条编号") as HTMLInputElement).value).toBe("D-023");
  expect(screen.getAllByText("待补编号").length).toBe(2);
  fireEvent.click(screen.getByRole("button", { name: "确认导入" }));
  await waitFor(() => {
    const posted = calls.find((call) => call.startsWith("POST /api/requirements/import"));
    expect(posted).toContain("D-022");
    expect(posted).toContain("D-023");
  });
  vi.unstubAllGlobals();
});

function json(body: unknown) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => "application/json" },
    json: async () => body,
  };
}
