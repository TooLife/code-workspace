import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { RepositoryDetailPage } from "../../src/pages/repositories/RepositoriesPage.tsx";

test("确认别名后删除仓库登记，并清掉本机目录配置", async () => {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method || "GET"} ${url}`);
      const path = url.split("?")[0];
      if (path === "/api/repositories" && (!init?.method || init.method === "GET")) {
        return json({
          items: [
            {
              id: "repo-1",
              alias: "orders",
              remote_url: "https://example.test/orders.git",
              commit_compare_branch: "production",
            },
          ],
          total: 1,
          page: 1,
          page_size: 100,
        });
      }
      if (path === "/api/repositories/repo-1/requirements") return json([]);
      if (init?.method === "DELETE") {
        return { ok: true, status: 204, headers: { get: (): string | null => null } };
      }
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/repositories/repo-1"]}>
        <Routes>
          <Route path="/repositories/:id" element={<RepositoryDetailPage />} />
          <Route path="/repositories" element={<p>仓库列表</p>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByRole("heading", { name: "orders" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "删除仓库" }));
  fireEvent.change(screen.getByLabelText("输入 orders 确认"), { target: { value: "orders" } });
  fireEvent.click(screen.getByRole("button", { name: "确认删除" }));
  expect(await screen.findByText("仓库列表")).toBeTruthy();
  expect(calls).toContain("DELETE /api/repositories/repo-1");
  expect(calls).toContain("DELETE /local/repositories/repo-1/path");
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
