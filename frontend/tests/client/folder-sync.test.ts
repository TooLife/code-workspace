import assert from "node:assert/strict";
import test from "node:test";
import { sameRepositoryFolder } from "../../client/local-routes.ts";

test("仓库子目录一致时不需要同步", () => {
  assert.equal(sameRepositoryFolder("/work/billing", "repo-1", "/work/billing/repo-1", ""), true);
  assert.equal(
    sameRepositoryFolder(
      "/work/billing",
      "repo-1",
      "/work/billing/repo-1/services/api",
      "services/api",
    ),
    true,
  );
  assert.equal(
    sameRepositoryFolder("/work/billing", "repo-1", "/work/billing/repo-1", "services/api"),
    false,
  );
});
