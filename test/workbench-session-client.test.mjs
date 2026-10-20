import test from "node:test";
import assert from "node:assert/strict";
import { api } from "../apps/web/src/shared/api/client.ts";

test("a login requirement does not try to recover a local session", async (t) => {
  const urls = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    urls.push(String(url));
    return Response.json({ code: "LOGIN_REQUIRED", error: "请先登录" }, { status: 401 });
  });
  await assert.rejects(api("/settings"), /请先登录/);
  assert.deepEqual(urls, ["/api/settings"]);
});
