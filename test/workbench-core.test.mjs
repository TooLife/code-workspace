import test from "node:test";
import assert from "node:assert/strict";

import { auditVersion, validateWorkspaceSlug } from "../packages/core/src/index.ts";

test("workspace slug accepts existing workspace names and rejects unsafe input", () => {
  assert.equal(validateWorkspaceSlug("REQ-102.core"), true);
  assert.equal(validateWorkspaceSlug("../escape"), false);
  assert.equal(validateWorkspaceSlug("has space"), false);
});

test("version audit reports missing workspaces and unchecked acceptance as FAIL", () => {
  const result = auditVersion({
    version: { id: "v1", name: "v2.0.0" },
    requirements: [
      {
        id: "r1",
        key: "REQ-102",
        title: "Workspace build",
        workspace: null,
        expectedRepositories: [],
        acceptanceItems: [{ id: "a1", content: "Can open", checkedAt: null }],
      },
    ],
  });

  assert.equal(result.result, "FAIL");
  assert.deepEqual(
    result.findings.map((finding) => finding.kind),
    ["missing_workspace", "unchecked_acceptance"],
  );
});

test("version audit reports extra repositories as WARN and complete mappings as PASS", () => {
  const baseRequirement = {
    id: "r1",
    key: "REQ-102",
    title: "Workspace build",
    expectedRepositories: [{ alias: "repo-core", branch: "feature/102" }],
    acceptanceItems: [{ id: "a1", content: "Can open", checkedAt: "2026-09-10T00:00:00.000Z" }],
  };

  const pass = auditVersion({
    version: { id: "v1", name: "v2.0.0" },
    requirements: [
      {
        ...baseRequirement,
        workspace: {
          id: "w1",
          filePath: "/tmp/cw-102.code-workspace",
          repositories: [{ alias: "repo-core", branch: "feature/102", pathExists: true }],
        },
      },
    ],
  });
  assert.equal(pass.result, "PASS");

  const warn = auditVersion({
    version: { id: "v1", name: "v2.0.0" },
    requirements: [
      {
        ...baseRequirement,
        workspace: {
          id: "w1",
          filePath: "/tmp/cw-102.code-workspace",
          repositories: [
            { alias: "repo-core", branch: "feature/102", pathExists: true },
            { alias: "repo-web", branch: "feature/102", pathExists: true },
          ],
        },
      },
    ],
  });
  assert.equal(warn.result, "WARN");
  assert.equal(warn.findings[0].kind, "extra_repository");
});
