import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { publicState, readState, resolveDisabledSkills, writeState } from "../../client/state.ts";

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
  assert.deepEqual(visible.disabledSkills, [
    "code-search",
    "impact-analysis",
    "requirement-draft",
    "think",
  ]);
  fs.rmSync(directory, { recursive: true });
});

test("默认停用 Skill 与 enabledSkills 显式覆盖可跨重启保留且兼容存量状态", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-client-skills-"));
  try {
    // 存量 state.json 仅禁用 repo-summary，升级后默认停用的 4 个 Skill 同样生效
    writeState(
      {
        root: "/tmp/work",
        git: "git",
        tools: {},
        repositoryPaths: {},
        mounts: {},
        disabledSkills: ["repo-summary"],
      },
      directory,
    );
    assert.deepEqual(resolveDisabledSkills(readState(directory)), [
      "code-search",
      "impact-analysis",
      "repo-summary",
      "requirement-draft",
      "think",
    ]);

    // 显式开启全部 4 个默认停用 Skill 后，即使 disabledSkills 为空也不会在重新读取时回弹
    writeState(
      {
        root: "/tmp/work",
        git: "git",
        tools: {},
        repositoryPaths: {},
        mounts: {},
        enabledSkills: ["code-search", "impact-analysis", "requirement-draft", "think"],
      },
      directory,
    );
    assert.deepEqual(resolveDisabledSkills(readState(directory)), []);
    assert.deepEqual(publicState(readState(directory), directory).disabledSkills, []);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
