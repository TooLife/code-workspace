import assert from "node:assert/strict";
import test from "node:test";
import { readAllPages } from "../../client/local-routes.ts";

test("分页接口会继续读取超过 100 条的关联", async () => {
  const original = global.fetch;
  global.fetch = (async (url: string | URL) => {
    const page = new URL(String(url)).searchParams.get("page");
    const items =
      page === "2"
        ? [{ id: "repo-101", alias: "last" }]
        : Array.from({ length: 100 }, (_, index) => ({
            id: "repo-" + index,
            alias: "repo-" + index,
          }));
    return {
      ok: true,
      json: async () => ({ items, total: 101, page: Number(page), page_size: 100 }),
    };
  }) as typeof fetch;
  try {
    const items = await readAllPages<{ id: string }>("http://api.invalid", "/api/repositories");
    assert.equal(items.length, 101);
    assert.equal(items.at(-1)?.id, "repo-101");
  } finally {
    global.fetch = original;
  }
});
