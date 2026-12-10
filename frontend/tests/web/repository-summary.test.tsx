import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { RepositoryDetailPage } from "../../src/pages/repositories/RepositoriesPage.tsx";

test("仓库详情页不再自动触发或提供重新生成按钮，展示已落库画像并支持手工修订", async () => {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method || "GET"} ${url} ${init?.body || ""}`);
      const path = url.split("?")[0];
      if (path === "/api/repositories" && (!init?.method || init.method === "GET")) {
        return json({
          items: [
            {
              id: "repo-1",
              alias: "orders",
              remote_url: "https://example.test/orders.git",
              commit_compare_branch: "production",
              ai_summary_enabled: false,
              ai_summary_json: JSON.stringify({
                domain: "订单",
                role: "domain-service",
                summary: "管理订单",
                status: "complete",
              }),
            },
          ],
          total: 1,
          page: 1,
          page_size: 100,
        });
      }
      if (path === "/api/repositories/repo-1/requirements") return json([]);
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/repositories/repo-1"]}>
        <Routes>
          <Route path="/repositories/:id" element={<RepositoryDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByText("管理订单")).toBeTruthy();
  expect(screen.getByText("订单")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "重新生成" })).toBeNull();
  expect(screen.queryByText("自动摘要")).toBeNull();
  expect(screen.queryByText("关闭摘要")).toBeNull();
  expect(calls.some((call) => call.includes("/ai-summary"))).toBe(false);

  fireEvent.click(screen.getByRole("button", { name: "编辑" }));
  fireEvent.change(screen.getByLabelText("摘要"), { target: { value: "只管理订单，不做支付" } });
  fireEvent.click(screen.getByRole("button", { name: "保存" }));
  expect(
    await screen.findByText("仓库画像已保存，下次在对话页使用 /repo-summary 生成时会参考此修订"),
  ).toBeTruthy();
  await waitFor(() => {
    const saved = calls.find((call) => call.startsWith("PATCH /api/repositories/repo-1"));
    expect(saved).toContain("userRevised");
    expect(saved).toContain("只管理订单，不做支付");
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
