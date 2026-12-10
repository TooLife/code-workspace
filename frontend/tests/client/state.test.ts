import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { publicState, readState, writeState } from "../../client/state.ts";

test("AI 密钥只留在客户端状态文件", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-client-"));
  writeState(
    {
      root: "/tmp/work",
      git: "git",
      tools: {},
      repositoryPaths: {},
      mounts: {},
      ai: { baseUrl: "https://example.test", model: "demo", apiKey: "secret-key" },
    },
    directory,
  );
  const stored = readState(directory);
  assert.equal(stored.ai?.apiKey, "secret-key");
  const visible = publicState(stored, directory);
  assert.equal(visible.ai?.apiKeySet, true);
  assert.equal("apiKey" in (visible.ai || {}), false);
  assert.equal(visible.paths.workspaces, "/tmp/work");
  assert.equal(visible.paths.reports, path.join(directory, "reviews"));
  fs.rmSync(directory, { recursive: true });
});
