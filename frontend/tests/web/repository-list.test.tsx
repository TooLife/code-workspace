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

test("编辑仓库支持修改仓库别名且提交 PATCH", async () => {
  const calls: string[] = [];
  let alias = "ms-price";
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method || "GET"} ${url} ${init?.body || ""}`);
      if (url === "/api/repositories/repo-9" && init?.method === "PATCH") {
        const parsed = JSON.parse(String(init.body || "{}")) as { alias?: string };
        if (parsed.alias) alias = parsed.alias;
        return json({
          id: "repo-9",
          alias,
          remote_url: "https://example.com/ms-price.git",
          subpath: "",
          commit_compare_branch: "production",
          review_enabled: true,
        });
      }
      if (url.split("?")[0] === "/api/repositories") {
        return json({
          items: [
            {
              id: "repo-9",
              alias,
              remote_url: "https://example.com/ms-price.git",
              subpath: "",
              commit_compare_branch: "production",
              review_enabled: true,
            },
          ],
          total: 1,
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
      <MemoryRouter initialEntries={["/repositories/repo-9"]}>
        <Routes>
          <Route path="/repositories/:id" element={<RepositoryDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  expect(await screen.findByRole("heading", { name: "ms-price" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "编辑仓库" }));
  const aliasInput = screen.getByLabelText("仓库别名") as HTMLInputElement;
  expect(aliasInput.readOnly).toBe(false);
  fireEvent.change(aliasInput, { target: { value: "ms-price-v2" } });
  fireEvent.click(screen.getByRole("button", { name: "保存修改" }));
  await waitFor(() => {
    const patched = calls.find((call) => call.startsWith("PATCH /api/repositories/repo-9"));
    expect(patched).toContain('"alias":"ms-price-v2"');
  });
  expect(await screen.findByRole("heading", { name: "ms-price-v2" })).toBeTruthy();
  vi.unstubAllGlobals();
});

test("仓库页支持创建业务模块分组、标记主要/辅助仓库并切换分组视图", async () => {
  const calls: string[] = [];
  let groups: Array<Record<string, unknown>> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method || "GET"} ${url} ${init?.body || ""}`);
      if (url === "/api/repository-groups" && init?.method === "POST") {
        const body = JSON.parse(String(init.body || "{}")) as {
          name: string;
          description: string;
          members: Array<{ repository_id: string; is_primary: boolean; sort_order: number }>;
        };
        const created = {
          id: "grp-1",
          name: body.name,
          description: body.description,
          sort_order: 0,
          primary_count: body.members.filter((m) => m.is_primary).length,
          total_count: body.members.length,
          members: body.members.map((m) => ({
            repository_id: m.repository_id,
            alias: m.repository_id === "repo-1" ? "ms-price" : "erp-common-web",
            remote_url: "https://example.test/repo.git",
            subpath: "",
            commit_compare_branch: "production",
            review_enabled: true,
            is_primary: m.is_primary,
            sort_order: m.sort_order,
          })),
        };
        groups = [created];
        return json(created);
      }
      if (url === "/api/repository-groups") {
        return json({ items: groups, total: groups.length });
      }
      if (url.split("?")[0] === "/api/repositories") {
        return json({
          items: [
            {
              id: "repo-1",
              alias: "ms-price",
              remote_url: "https://example.test/ms-price.git",
              commit_compare_branch: "production",
              review_enabled: true,
              groups: groups.length ? [{ id: "grp-1", name: "ERP价格模块", is_primary: true }] : [],
            },
            {
              id: "repo-2",
              alias: "erp-common-web",
              remote_url: "https://example.test/erp-common-web.git",
              commit_compare_branch: "production",
              review_enabled: true,
              groups: groups.length
                ? [{ id: "grp-1", name: "ERP价格模块", is_primary: false }]
                : [],
            },
          ],
          total: 2,
          page: 1,
          page_size: 100,
        });
      }
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/repositories"]}>
        <Routes>
          <Route path="/repositories" element={<RepositoriesPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  expect(await screen.findByText("ms-price")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "新建分组" }));
  fireEvent.change(screen.getByLabelText("分组名称"), { target: { value: "ERP价格模块" } });
  fireEvent.change(screen.getByLabelText("模块说明"), { target: { value: "价格核心服务模板" } });
  fireEvent.click(screen.getByLabelText(/ms-price/));
  fireEvent.click(screen.getByLabelText(/erp-common-web/));
  const roleButtons = screen.getAllByRole("button", { name: "主要仓库" });
  expect(roleButtons.length).toBe(2);
  fireEvent.click(roleButtons[0]);
  fireEvent.click(screen.getByRole("button", { name: "创建分组" }));

  await waitFor(() => {
    expect(calls.some((call) => call.startsWith("POST /api/repository-groups"))).toBe(true);
  });
  expect(await screen.findByRole("heading", { name: "ERP价格模块" })).toBeTruthy();
  expect(screen.getByText("主要 1 · 共 2 仓")).toBeTruthy();
  expect(screen.getByRole("link", { name: /以此模板建 Workspace/ })).toBeTruthy();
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
