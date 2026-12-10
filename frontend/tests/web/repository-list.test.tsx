import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import {
  RepositoriesPage,
  RepositoryDetailPage,
} from "../../src/pages/repositories/RepositoriesPage.tsx";

test("仓库列表展示别名，新增只登记地址", async () => {
  const calls: string[] = [];
  let created = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method || "GET"} ${url} ${init?.body || ""}`);
      if (url.split("?")[0] === "/api/repositories" && init?.method === "POST") {
        created = true;
        return json({
          id: "repo-9",
          alias: "ms-price",
          remote_url: "https://example.com/ms-price.git",
          commit_compare_branch: "production",
        });
      }
      if (url.split("?")[0] === "/api/repositories") {
        return json({
          items: [
            ...(created
              ? [
                  {
                    id: "repo-9",
                    alias: "ms-price",
                    remote_url: "https://example.com/ms-price.git",
                    commit_compare_branch: "production",
                  },
                ]
              : []),
            {
              id: "repo-1",
              alias: "api",
              remote_url: "https://example.com/api.git",
              commit_compare_branch: "main",
            },
          ],
          total: created ? 2 : 1,
          page: 1,
          page_size: 100,
        });
      }
      if (String(url).includes("/requirements")) return json([]);
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/repositories"]}>
        <Routes>
          <Route path="/repositories" element={<RepositoriesPage />} />
          <Route path="/repositories/:id" element={<RepositoryDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByRole("heading", { name: "api" })).toBeTruthy();
  expect(screen.getByText("https://example.com/api.git")).toBeTruthy();
  expect(screen.getByText("参与审查")).toBeTruthy();
  expect(screen.queryByText("关闭摘要")).toBeNull();
  expect(screen.queryByText("自动摘要")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "新增仓库" }));
  expect(screen.queryByLabelText("自动 AI 仓库摘要")).toBeNull();
  fireEvent.change(screen.getByLabelText("仓库别名"), { target: { value: "ms-price" } });
  fireEvent.change(screen.getByLabelText("远程仓库地址"), {
    target: { value: "https://example.com/ms-price.git" },
  });
  fireEvent.click(screen.getByRole("button", { name: "确认新增" }));
  await waitFor(() => {
    const posted = calls.find((call) => call.startsWith("POST /api/repositories"));
    expect(posted).toContain("ms-price");
    expect(posted).toContain("production");
    expect(calls.some((call) => call.includes("/clone"))).toBe(false);
  });
  expect(await screen.findByText("仓库已登记")).toBeTruthy();
  expect(screen.getByRole("heading", { name: "ms-price" })).toBeTruthy();
  fireEvent.click(screen.getByRole("link", { name: "仓库" }));
  fireEvent.change(await screen.findByLabelText("搜索仓库"), { target: { value: "ms-price" } });
  expect(screen.getByRole("heading", { name: "ms-price" })).toBeTruthy();
  expect(screen.queryByRole("heading", { name: "api" })).toBeNull();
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
