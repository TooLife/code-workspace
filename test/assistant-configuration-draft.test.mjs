import test from "node:test";
import assert from "node:assert/strict";
import {
  configurationDraft as reduce,
  emptyConfigurationDraft,
} from "../apps/web/src/features/assistant/configuration-draft.ts";
const saved = { type: "hydrate", scope: "user:device", root: "", git: "git" };
test("selected directory and edited Git path survive repeated heartbeat refreshes", () => {
  let draft = reduce(emptyConfigurationDraft, saved);
  draft = reduce(draft, { type: "change", field: "root", value: "C:\\workspaces" });
  draft = reduce(draft, { type: "change", field: "git", value: "C:\\Git\\bin\\git.exe" });
  for (let i = 0; i < 5; i++) draft = reduce(draft, { ...saved });
  assert.equal(draft.root, "C:\\workspaces");
  assert.equal(draft.git, "C:\\Git\\bin\\git.exe");
  draft = reduce(draft, { type: "saved", scope: draft.scope, root: draft.root, git: draft.git });
  draft = reduce(draft, { ...saved, root: "C:\\workspaces", git: "C:\\Git\\bin\\git.exe" });
  assert.equal(draft.root, "C:\\workspaces");
  assert.equal(draft.dirty.root, false);
});
test("account and device changes replace the old draft; delayed saves cannot clear newer edits", () => {
  let draft = reduce(emptyConfigurationDraft, saved);
  draft = reduce(draft, { type: "change", field: "root", value: "/tmp/first" });
  draft = reduce(draft, { type: "change", field: "root", value: "/tmp/second" });
  draft = reduce(draft, { type: "saved", scope: draft.scope, root: "/tmp/first", git: "git" });
  draft = reduce(draft, { ...saved, root: "/tmp/first" });
  assert.equal(draft.root, "/tmp/second");
  draft = reduce(draft, { ...saved, scope: "other:device", root: "/tmp/other" });
  assert.equal(draft.root, "/tmp/other");
  assert.equal(draft.dirty.root, false);
  draft = reduce(draft, { type: "change", field: "root", value: "/tmp/other-draft" });
  draft = reduce(draft, {
    type: "saved",
    scope: "user:device",
    root: "/tmp/other-draft",
    git: "git",
  });
  assert.equal(draft.dirty.root, true);
});
