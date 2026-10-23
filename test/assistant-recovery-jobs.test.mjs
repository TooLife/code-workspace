import assert from "node:assert/strict";
import test from "node:test";
import { latestPerWorkspace } from "../apps/web/src/features/assistant/recovery-jobs.ts";

const job = (id, workspaceId, state, updatedAt, error) => ({
  id,
  state,
  updatedAt,
  error,
  input: { workspaceId, slug: "ws-" + workspaceId },
});

test("only the newest job per workspace decides that workspace", () => {
  const jobs = [
    job("local:a", "w1", "failed", "2026-10-23T09:13:38.000Z", "missing remote"),
    job("local:b", "w1", "succeeded", "2026-10-23T09:16:32.000Z"),
  ];
  assert.deepEqual(latestPerWorkspace(jobs), []);
});

test("a newer failure still surfaces after an older success", () => {
  const jobs = [
    job("local:a", "w1", "succeeded", "2026-10-23T09:16:32.000Z"),
    job("local:b", "w1", "failed", "2026-10-23T10:00:00.000Z", "branch taken"),
  ];
  const pending = latestPerWorkspace(jobs);
  assert.equal(pending.length, 1);
  assert.equal(pending[0][0], "w1");
  assert.equal(pending[0][1].error, "branch taken");
});

test("unfinished states are reported and cancelled work is not", () => {
  const jobs = [
    job("local:a", "w1", "running", "2026-10-23T09:00:00.000Z"),
    job("local:b", "w2", "interrupted", "2026-10-23T09:00:00.000Z"),
    job("local:c", "w3", "cancelled", "2026-10-23T09:00:00.000Z"),
  ];
  assert.deepEqual(
    latestPerWorkspace(jobs).map(([id, entry]) => [id, entry.state]),
    [
      ["w1", "running"],
      ["w2", "interrupted"],
    ],
  );
});

test("jobs without a workspace and without timestamps are handled", () => {
  assert.deepEqual(latestPerWorkspace([{ id: "local:x", state: "failed", input: {} }]), []);
  const noTimestamps = [job("local:a", "w1", "failed"), job("local:b", "w1", "failed")];
  assert.equal(latestPerWorkspace(noTimestamps).length, 1);
});
