import assert from "node:assert/strict";
import test from "node:test";
import { adoptCacheKey, missingMounts } from "../apps/web/src/features/assistant/adopt-policy.ts";

const mount = (workspaceId, exists = true) => ({
  workspaceId,
  workbenchId: "w",
  userId: "u",
  revision: 1,
  workspaceFile: "/root/cw-a/a.code-workspace",
  directory: "/root/cw-a",
  verifiedAt: "2026-01-01T00:00:00.000Z",
  exists,
});

test("only workspaces without a usable local copy are adopted", () => {
  const records = [
    { id: "a", slug: "a", definitionRevision: 2, repositories: [{ alias: "one" }] },
    { id: "b", slug: "b", definitionRevision: 1, repositories: [{ alias: "two" }] },
    { id: "c", slug: "c", definitionRevision: 3, repositories: [] },
  ];
  assert.deepEqual(missingMounts(records, [mount("a"), mount("b", false)]), [
    { workspaceId: "b", slug: "b", definitionRevision: 1, aliases: ["two"] },
    { workspaceId: "c", slug: "c", definitionRevision: 3, aliases: [] },
  ]);
});

test("records without a revision are not adopted", () => {
  assert.deepEqual(missingMounts([{ id: "a", slug: "a" }], []), []);
  assert.deepEqual(missingMounts([{ id: "a", slug: "a", definitionRevision: 0 }], []), []);
});

test("nested and repeated records are walked once", () => {
  const record = { id: "a", slug: "a", definitionRevision: 1, repositories: [{ alias: "x" }] };
  const payload = {
    workspaces: [record],
    duplicates: [record],
    requirement: { workspace: record },
  };
  assert.deepEqual(missingMounts(payload, []), [
    { workspaceId: "a", slug: "a", definitionRevision: 1, aliases: ["x"] },
  ]);
});

test("repository aliases never recurse into adoption candidates", () => {
  const payload = [
    {
      id: "a",
      slug: "a",
      definitionRevision: 1,
      repositories: [{ id: "child", slug: "child", definitionRevision: 9 }],
    },
  ];
  assert.deepEqual(missingMounts(payload, []), [
    { workspaceId: "a", slug: "a", definitionRevision: 1, aliases: [] },
  ]);
});

test("the throttle key ignores item order but tracks revisions", () => {
  const a = { workspaceId: "a", slug: "a", definitionRevision: 1, aliases: [] };
  const b = { workspaceId: "b", slug: "b", definitionRevision: 2, aliases: [] };
  assert.equal(adoptCacheKey("d", "/root", [a, b]), adoptCacheKey("d", "/root", [b, a]));
  assert.notEqual(
    adoptCacheKey("d", "/root", [a, b]),
    adoptCacheKey("d", "/root", [a, { ...b, definitionRevision: 3 }]),
  );
  assert.notEqual(adoptCacheKey("d", "/root", [a, b]), adoptCacheKey("other", "/root", [a, b]));
});
