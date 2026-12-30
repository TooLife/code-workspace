import assert from "node:assert/strict";
import test from "node:test";
import {
  derivePageContext,
  getSceneQuickActions,
  resolveDockScene,
} from "../../src/lib/dock-scene.ts";

test("resolveDockScene parses entity detail routes and special version routes", () => {
  assert.deepEqual(resolveDockScene("/workspaces/ws-123"), {
    kind: "entity_detail",
    entityType: "workspace",
    entityId: "ws-123",
    label: "工作台",
  });
  assert.deepEqual(resolveDockScene("/requirements/req-456"), {
    kind: "entity_detail",
    entityType: "requirement",
    entityId: "req-456",
    label: "需求",
  });
  assert.deepEqual(resolveDockScene("/versions/rel-789"), {
    kind: "entity_detail",
    entityType: "release",
    entityId: "rel-789",
    label: "版本",
  });
  assert.deepEqual(resolveDockScene("/repositories/repo-abc"), {
    kind: "entity_detail",
    entityType: "repository",
    entityId: "repo-abc",
    label: "仓库",
  });
  assert.equal(resolveDockScene("/versions/archives").kind, "archives");
  assert.deepEqual(resolveDockScene("/versions/unscheduled"), {
    kind: "entity_list",
    entityType: "release",
    label: "未排期",
  });
});

test("resolveDockScene parses list, inbox, settings, chat and global fallback", () => {
  assert.deepEqual(resolveDockScene("/workspaces"), {
    kind: "entity_list",
    entityType: "workspace",
    label: "工作台",
  });
  assert.deepEqual(resolveDockScene("/requirements"), {
    kind: "entity_list",
    entityType: "requirement",
    label: "需求",
  });
  assert.equal(resolveDockScene("/inbox").kind, "inbox");
  assert.equal(resolveDockScene("/settings").kind, "settings");
  assert.equal(resolveDockScene("/chat/abc").kind, "chat");
  assert.equal(resolveDockScene("/unknown").kind, "global");
});

test("derivePageContext stays consistent with resolveDockScene", () => {
  assert.deepEqual(derivePageContext("/workspaces/w1"), {
    path: "/workspaces/w1",
    workspace_id: "w1",
  });
  assert.deepEqual(derivePageContext("/requirements/r1"), {
    path: "/requirements/r1",
    requirement_id: "r1",
  });
  assert.deepEqual(derivePageContext("/versions/v1"), {
    path: "/versions/v1",
    release_id: "v1",
  });
  assert.deepEqual(derivePageContext("/repositories/g1"), {
    path: "/repositories/g1",
    repository_id: "g1",
  });
  assert.equal(derivePageContext("/versions/unscheduled"), null);
  assert.equal(derivePageContext("/versions/archives"), null);
});

test("getSceneQuickActions returns contextual cold-start actions", () => {
  const repoActions = getSceneQuickActions(resolveDockScene("/repositories/r1"));
  assert.equal(repoActions[0]?.skillId, "repo-summary");
  assert.equal(repoActions[0]?.includeEntityMention, true);
  assert.equal(getSceneQuickActions(resolveDockScene("/inbox")).length, 0);
});
