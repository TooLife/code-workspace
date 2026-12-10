import { fireEvent, render, screen } from "@testing-library/react";
import { ReviewNotify } from "../../src/pages/versions/ReviewNotify.tsx";

test("过期审查必须确认后才能发送，并能看到发送记录", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (String(url).includes("notification-preview")) {
        return json({
          token: "t1",
          previous: null,
          content: "【版本审查】",
          platform: "wecom",
          stale: true,
        });
      }
      if (String(url).includes("/review/deliveries")) {
        return json([
          {
            id: "d1",
            created_at: "2026-12-09T01:00:00Z",
            state: "sent",
            message: "平台已接收",
          },
        ]);
      }
      return json({ message: "平台已接收" });
    }),
  );
  render(<ReviewNotify releaseId="rel-1" summary="旧摘要" />);
  fireEvent.click(screen.getByRole("button", { name: "发送审查通知" }));
  expect(await screen.findByRole("checkbox", { name: "我确认发送已过期报告" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "确认发送" })).toHaveProperty("disabled", true);
  fireEvent.click(screen.getByRole("checkbox", { name: "我确认发送已过期报告" }));
  expect(screen.getByRole("button", { name: "确认发送" })).toHaveProperty("disabled", false);
  expect(await screen.findByText(/平台已接收/)).toBeTruthy();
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
