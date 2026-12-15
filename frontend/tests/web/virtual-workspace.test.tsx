import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { VirtualWorkspaceDialog } from "../../src/pages/requirements/VirtualWorkspaceDialog.tsx";

test("未关联快速绑定与工作台创建 Workspace 使用一致的编辑布局并支持粘贴识别", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (String(url).includes("/api/repositories")) {
        return json({
          items: [
            {
              id: "repo-1",
              alias: "supply-goods-ms",
              remote_url: "git@example.com:a.git",
              commit_compare_branch: "production",
            },
          ],
          total: 1,
          page: 1,
          page_size: 100,
        });
      }
      return json({ items: [], total: 0, page: 1, page_size: 20 });
    }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <VirtualWorkspaceDialog
        requirementId="req-1"
        requirement={{
          id: "req-1",
          key: "req1",
          title: "需求1req",
          content_md: "",
          cancelled_at: null,
        }}
        compact
      />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "未关联，点击快速绑定" }));
  const dialog = await screen.findByRole("dialog", { name: "创建 Workspace" });
  expect(dialog.className).toContain("workspace-editor");
  expect(dialog.className).toContain("workspace-creator");
  expect(dialog.querySelector(".we-header")).toBeTruthy();
  expect(dialog.querySelector(".we-basics")).toBeTruthy();
  expect(dialog.querySelector(".we-body .we-picker")).toBeTruthy();
  expect(dialog.querySelector(".we-body .we-config")).toBeTruthy();
  expect(dialog.querySelector(".we-footer")).toBeTruthy();
  expect(screen.getByLabelText("Workspace 名称")).toHaveProperty("value", "requirement-req1");
  expect(screen.getByLabelText("描述")).toHaveProperty("value", "需求1req");
  expect(await screen.findByRole("checkbox", { name: "挂载 supply-goods-ms" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "新增" })).toBeTruthy();
  expect(screen.getByRole("region", { name: "已选择的仓库" })).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "粘贴识别" }));
  fireEvent.change(screen.getByLabelText("仓库与分支"), {
    target: { value: "supply-goods-ms(feature/orders)\nmissing-repo：main" },
  });
  fireEvent.click(screen.getByRole("button", { name: "识别并预览" }));
  expect(await screen.findByText("missing-repo 不是已登记仓库，请从左侧列表选择")).toBeTruthy();
  await waitFor(() => {
    expect(screen.getByRole("checkbox", { name: "挂载 supply-goods-ms" })).toHaveProperty(
      "checked",
      true,
    );
    expect(screen.getByLabelText("目标分支")).toHaveProperty("value", "feature/orders");
  });
  const preview = screen.getByRole("region", { name: "已选择的仓库" });
  expect(preview.textContent).toContain("supply-goods-ms");
  expect(within(preview).getByDisplayValue("feature/orders")).toBeTruthy();
  vi.unstubAllGlobals();
});

test("从需求加载到本地时使用一致的编辑布局并显示创建日志", async () => {
  let finish = () => {};
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith("/materialize-log")) {
        return json({ state: "running", logs: ["创建 worktree：repo-1"], error: "" });
      }
      if ((init?.method || "GET") === "POST" && String(url).includes("/materialize")) {
        await gate;
        return json({ path: "/tmp/work/cw-billing" });
      }
      if (String(url).split("?")[0] === "/api/workspaces" && init?.method === "POST") {
        return json({ id: "ws-9", slug: "billing", kind: "local", repositories: [] });
      }
      if (String(url).includes("/api/repositories")) {
        return json({
          items: [
            {
              id: "repo-1",
              alias: "api",
              remote_url: "https://example.test/api.git",
              commit_compare_branch: "main",
            },
          ],
          total: 1,
          page: 1,
          page_size: 100,
        });
      }
      if (String(url) === "/local/settings") return json({ root: "/tmp/work" });
      return json({ items: [], total: 0, page: 1, page_size: 20 });
    }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <VirtualWorkspaceDialog requirementId="req-1" embedded local />
    </QueryClientProvider>,
  );
  fireEvent.change(screen.getByLabelText("Workspace 名称"), { target: { value: "billing" } });
  fireEvent.click(await screen.findByRole("checkbox", { name: "挂载 api" }));
  fireEvent.change(screen.getByLabelText("目标分支"), { target: { value: "feature/billing" } });
  fireEvent.click(screen.getByRole("button", { name: "确认加载到本地" }));
  expect(await screen.findByText("创建 worktree：repo-1")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /查看日志/ }));
  expect(screen.getByRole("button", { name: /收起日志/ })).toBeTruthy();
  finish();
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
