import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { ArchiveCenterPage } from "../../src/pages/versions/ArchiveCenterPage.tsx";

test("归档需求可以按版本和仓库筛选", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const path = url.split("?")[0];
      if (path === "/api/releases") {
        return json({
          items: [
            {
              id: "rel-1",
              name: "V1",
              notes_md: "",
              release_date: "2026-12-01",
              archived_at: "2026-12-02",
              requirement_ids: ["req-1"],
            },
            {
              id: "rel-2",
              name: "V2",
              notes_md: "",
              release_date: "2026-12-08",
              archived_at: "2026-12-09",
              requirement_ids: ["req-2"],
            },
          ],
          total: 2,
          page: 1,
          page_size: 100,
        });
      }
      if (path === "/api/archive/requirements") {
        return json({
          items: [
            {
              id: "req-1",
              key: "#1",
              title: "映射",
              content_md: "",
              cancelled_at: null,
            },
            {
              id: "req-2",
              key: "#2",
              title: "工作区",
              content_md: "",
              cancelled_at: null,
            },
          ],
          total: 2,
          page: 1,
          page_size: 100,
        });
      }
      if (path === "/api/workspaces") {
        return json({
          items: [
            {
              id: "ws-0",
              slug: "mapped-ws",
              description: "订单工作区",
              kind: "virtual",
              requirement_id: "req-1",
              local_state: "not_created",
              archived_at: null,
              repositories: [{ repository_id: "repo-a", branch: "main", mode: "worktree" }],
            },
            {
              id: "ws-1",
              slug: "orders-ws",
              description: "",
              kind: "virtual",
              requirement_id: "req-2",
              local_state: "not_created",
              archived_at: null,
              repositories: [{ repository_id: "repo-b", branch: "main", mode: "worktree" }],
            },
          ],
          total: 2,
          page: 1,
          page_size: 100,
        });
      }
      if (path === "/api/repositories") {
        return json({
          items: [
            {
              id: "repo-a",
              alias: "orders",
              remote_url: null,
              commit_compare_branch: "production",
            },
            {
              id: "repo-b",
              alias: "billing",
              remote_url: null,
              commit_compare_branch: "production",
            },
          ],
          total: 2,
          page: 1,
          page_size: 100,
        });
      }
      if (path.endsWith("/archive-preview")) {
        return json({
          name: "V2",
          archived: true,
          requirements: [
            {
              id: "req-2",
              key: "#2",
              title: "工作区",
              workspace_slug: "orders-ws",
              affected: true,
            },
          ],
          requirement_count: 1,
          workspace_count: 1,
          retained_count: 0,
        });
      }
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ArchiveCenterPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByRole("heading", { name: "V1" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /需求/ }));
  expect(await screen.findByText("映射")).toBeTruthy();
  expect(screen.getByText("工作区")).toBeTruthy();
  fireEvent.change(screen.getByLabelText("筛选仓库"), { target: { value: "repo-a" } });
  expect(screen.getByText("映射")).toBeTruthy();
  expect(screen.queryByText("工作区")).toBeNull();
  fireEvent.change(screen.getByLabelText("筛选仓库"), { target: { value: "" } });
  fireEvent.change(screen.getByLabelText("筛选版本"), { target: { value: "rel-2" } });
  expect(screen.getByText("工作区")).toBeTruthy();
  expect(screen.queryByText("映射")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /^版本/ }));
  fireEvent.click(screen.getAllByRole("button", { name: "恢复版本" })[0]);
  expect(await screen.findByRole("dialog", { name: "恢复 V2" })).toBeTruthy();
  expect(await screen.findByText("Workspace · orders-ws")).toBeTruthy();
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
