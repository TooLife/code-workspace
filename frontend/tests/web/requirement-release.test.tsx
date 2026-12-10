import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { RequirementDetailPage } from "../../src/pages/requirements/RequirementsPage.tsx";

test("需求详情标出所属版本，没有版本时进入待排期", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const path = url.split("?")[0];
      if (path === "/api/requirements") {
        return json({
          items: [
            {
              id: "req-1",
              key: "PAY-1",
              title: "支付",
              content_md: "",
              cancelled_at: null,
              updated_at: "2026-12-06T02:00:00.000Z",
            },
          ],
          total: 1,
          page: 1,
          page_size: 100,
        });
      }
      if (path === "/api/releases") {
        return json({
          items: [
            {
              id: "rel-1",
              name: "V1.9.13",
              notes_md: "",
              release_date: "2026-12-08",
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
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/requirements/req-1"]}>
        <Routes>
          <Route path="/requirements/:id" element={<RequirementDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  const link = await screen.findByRole("link", { name: /V1\.9\.13/ });
  expect(link.getAttribute("href")).toBe("/versions/rel-1");
  expect(link.textContent).toContain("发布 2026-12-08");
  expect(screen.getByText("尚未填写需求内容。")).toBeTruthy();
  expect(screen.getByText(/更新于/)).toBeTruthy();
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
