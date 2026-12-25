import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { VirtualWorkspaceDialog } from "../../src/pages/requirements/VirtualWorkspaceDialog.tsx";
import { WorkbenchPage } from "../../src/pages/workbench/WorkbenchPage.tsx";
import { WorkspaceDetailPage } from "../../src/pages/workbench/WorkspaceDetailPage.tsx";

const MOCK_REPOS = [
  {
    id: "repo-1",
    alias: "erpPrice_PC",
    remote_url: "git@example.com:team/erpPrice_PC.git",
    commit_compare_branch: "production",
  },
  {
    id: "repo-2",
    alias: "ms-price",
    remote_url: "git@example.com:team/ms-price.git",
    commit_compare_branch: "production",
  },
  {
    id: "repo-3",
    alias: "supply-goods-ms",
    remote_url: "git@example.com:team/supply-goods-ms.git",
    commit_compare_branch: "main",
  },
];

function json(body: unknown) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => "application/json" },
    json: async () => body,
  };
}

function stubWorkspaceFetch() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const target = String(url).split("?")[0];
      if (target === "/api/repositories") {
        return json({ items: MOCK_REPOS, total: MOCK_REPOS.length, page: 1, page_size: 100 });
      }
      if (target === "/api/repository-groups") {
        return json({
          items: [
            {
              id: "grp-1",
              name: "ERP价格管理",
              primary_count: 2,
              members: [
                { repository_id: "repo-1", alias: "erpPrice_PC", is_primary: true },
                { repository_id: "repo-2", alias: "ms-price", is_primary: true },
              ],
            },
          ],
        });
      }
      if (target === "/api/workspaces") {
        return json({
          items: [
            {
              id: "ws-1",
              slug: "requirement-d-016",
              description: "分商圈周选品分类表",
              kind: "local",
              local_state: "ready",
              archived_at: null,
              repositories: [
                {
                  repository_id: "repo-1",
                  branch: "feat/d-016",
                  from_ref: "production",
                  mode: "worktree",
                  subpath: "",
                },
                {
                  repository_id: "repo-2",
                  branch: "feat/d-016",
                  from_ref: "production",
                  mode: "worktree",
                  subpath: "",
                },
              ],
            },
          ],
          total: 1,
          page: 1,
          page_size: 20,
        });
      }
      if (target === "/local/settings") return json({ root: "/Users/demo/code-workspace" });
      if (target === "/local/mounts") {
        return json({
          items: [
            {
              workspaceId: "ws-1",
              directory: "/Users/demo/code-workspace/cw-requirement-d-016",
              workspaceFile:
                "/Users/demo/code-workspace/cw-requirement-d-016/cw-requirement-d-016.code-workspace",
            },
          ],
        });
      }
      return json({ items: [], total: 0, page: 1, page_size: 20, folders: [], sessions: [] });
    }),
  );
}

test("方案 A：虚拟创建弹窗移除中部预览墙，支持右表多行直接填分支、批量填充与按行展开高级配置", async () => {
  stubWorkspaceFetch();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <VirtualWorkspaceDialog
        requirementId="req-1"
        requirement={{
          id: "req-1",
          key: "D-016",
          title: "分商圈周选品分类表",
          content_md: "",
          cancelled_at: null,
        }}
        compact
      />
    </QueryClientProvider>,
  );

  fireEvent.click(screen.getByRole("button", { name: "未关联，点击快速绑定" }));
  const dialog = await screen.findByRole("dialog", { name: "创建 Workspace" });

  // 1. 不存在冗余中部预览卡片墙，且头部有统一关闭按钮、无重复解释副标题
  expect(dialog.querySelector(".we-selection-preview")).toBeNull();
  expect(within(dialog).getByRole("button", { name: "关闭弹窗" })).toBeTruthy();
  expect(dialog.textContent).not.toContain("仅保存名称，不创建本地目录");

  // 2. 点击模板选入 2 个仓库后，右侧表格同时呈现 2 行的行内分支输入框
  fireEvent.click(await within(dialog).findByRole("button", { name: /ERP价格管理/ }));
  const selectedRegion = within(dialog).getByRole("region", { name: "已选择的仓库" });
  const branchA = within(selectedRegion).getByLabelText("目标分支 erpPrice_PC");
  const branchB = within(selectedRegion).getByLabelText("目标分支 ms-price");
  expect(branchA).toHaveProperty("value", "");
  expect(branchB).toHaveProperty("value", "");

  // 3. 批量目标分支一键同步到全部已选行，后续新勾选仓库自动沿用批量分支
  fireEvent.change(within(selectedRegion).getByLabelText("批量目标分支"), {
    target: { value: "feat/d-016" },
  });
  fireEvent.click(within(selectedRegion).getByRole("button", { name: "应用全部" }));
  expect(within(selectedRegion).getByLabelText("目标分支 erpPrice_PC")).toHaveProperty(
    "value",
    "feat/d-016",
  );
  expect(within(selectedRegion).getByLabelText("目标分支 ms-price")).toHaveProperty(
    "value",
    "feat/d-016",
  );

  fireEvent.click(within(dialog).getByRole("checkbox", { name: "挂载 supply-goods-ms" }));
  expect(within(selectedRegion).getByLabelText("目标分支 supply-goods-ms")).toHaveProperty(
    "value",
    "feat/d-016",
  );

  // 4. 高级配置默认折叠，点击行内按钮展开挂载方式下拉（带统一下拉包裹）
  expect(within(selectedRegion).queryByLabelText("挂载方式")).toBeNull();
  const toggleBtn = within(selectedRegion).getByRole("button", { name: "高级配置 erpPrice_PC" });
  expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(toggleBtn);
  expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");
  const modeSelect = within(selectedRegion).getByLabelText("挂载方式");
  expect(modeSelect.closest(".we-select-wrap")).toBeTruthy();

  vi.unstubAllGlobals();
});

test("方案 A：工作台本地创建与详情编辑弹窗统一采用左选右配紧凑表并支持批量填充", async () => {
  stubWorkspaceFetch();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/workspaces"]}>
        <Routes>
          <Route path="/workspaces" element={<WorkbenchPage />} />
          <Route path="/workspaces/:id" element={<WorkspaceDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  // 本地创建弹窗
  fireEvent.click(await screen.findByRole("button", { name: "创建 Workspace" }));
  const createDialog = await screen.findByRole("dialog", { name: "创建 Workspace" });
  expect(createDialog.querySelector(".we-selection-preview")).toBeNull();
  fireEvent.click(await within(createDialog).findByRole("button", { name: /ERP价格管理/ }));
  const createRegion = within(createDialog).getByRole("region", { name: "已选择的仓库" });
  fireEvent.change(within(createRegion).getByLabelText("批量目标分支"), {
    target: { value: "feat/local-batch" },
  });
  fireEvent.click(within(createRegion).getByRole("button", { name: "应用全部" }));
  expect(within(createRegion).getByLabelText("目标分支 erpPrice_PC")).toHaveProperty(
    "value",
    "feat/local-batch",
  );
  expect(within(createRegion).getByLabelText("目标分支 ms-price")).toHaveProperty(
    "value",
    "feat/local-batch",
  );
  fireEvent.click(within(createRegion).getByRole("button", { name: "高级配置 erpPrice_PC" }));
  expect(within(createRegion).getByLabelText("From Branch")).toHaveProperty("value", "production");
  expect(within(createRegion).getByRole("button", { name: "克隆到本机" })).toBeTruthy();

  view.unmount();

  // 详情编辑弹窗
  const detailClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={detailClient}>
      <MemoryRouter initialEntries={["/workspaces/ws-1"]}>
        <Routes>
          <Route path="/workspaces/:id" element={<WorkspaceDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "更多工作区操作" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "编辑 Workspace" }));
  const editDialog = await screen.findByRole("dialog", { name: "编辑 Workspace" });
  expect(editDialog.querySelector(".we-selection-preview")).toBeNull();
  expect(within(editDialog).getByRole("button", { name: "关闭弹窗" })).toBeTruthy();
  expect(within(editDialog).getByRole("button", { name: "取消" })).toBeTruthy();
  const editRegion = within(editDialog).getByRole("region", { name: "已选择的仓库" });
  expect(within(editRegion).getByLabelText("目标分支 erpPrice_PC")).toHaveProperty(
    "value",
    "feat/d-016",
  );
  expect(within(editRegion).getByLabelText("目标分支 ms-price")).toHaveProperty(
    "value",
    "feat/d-016",
  );
  fireEvent.click(within(editRegion).getByRole("button", { name: "高级配置 erpPrice_PC" }));
  expect(within(editRegion).getByLabelText("分支操作")).toBeTruthy();
  expect(within(editRegion).getByLabelText("Subpath")).toBeTruthy();

  vi.unstubAllGlobals();
});
