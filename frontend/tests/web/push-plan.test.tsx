import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { VersionDetailPage } from "../../src/pages/versions/VersionsPage.tsx";

test("推送计划保存到版本接口，不把正文发给本机 AI", async () => {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method || "GET"} ${url} ${init?.body || ""}`);
      if (String(url).endsWith("/push-plan") && init?.method === "PUT") {
        return json({
          version_name: "V1.9.13",
          release_date: "2026-12-08",
          project_name: "供端商品",
          version_type: "小版本",
          wiki: "https://example.test/doc",
          scripts: "",
          configs: "",
          requirements: [{ key: "PAY-9", title: "支付" }],
          repositories: [],
        });
      }
      if (String(url).endsWith("/push-plan")) {
        return json({
          version_name: "V1.9.13",
          release_date: "2026-12-08",
          project_name: "供端商品",
          version_type: "小版本",
          wiki: "",
          scripts: "",
          configs: "",
          requirements: [{ key: "PAY-9", title: "支付" }],
          repositories: [],
        });
      }
      if (String(url).split("?")[0] === "/api/releases") {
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
      <MemoryRouter initialEntries={["/versions/rel-1"]}>
        <Routes>
          <Route path="/versions/:id" element={<VersionDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "推送计划" }));
  expect(screen.queryByRole("button", { name: "AI 生成" })).toBeNull();
  fireEvent.change(await screen.findByLabelText("wiki"), {
    target: { value: "https://example.test/doc" },
  });
  const copied: string[] = [];
  Object.assign(navigator, {
    clipboard: {
      writeText: async (text: string) => {
        copied.push(text);
      },
    },
  });
  fireEvent.click(screen.getByRole("button", { name: "复制" }));
  expect(await screen.findByText("推送计划已复制")).toBeTruthy();
  expect(copied[0]).toContain("https://example.test/doc");
  fireEvent.click(screen.getByRole("button", { name: "保存推送计划" }));
  await waitFor(() => {
    const posted = calls.find((call) => call.startsWith("PUT /api/releases/rel-1/push-plan"));
    expect(posted).toContain("https://example.test/doc");
  });
  expect(calls.some((call) => call.includes("/local/ai/push-plan"))).toBe(false);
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
