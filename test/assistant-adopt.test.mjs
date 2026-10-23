import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { assistantFixture } from "./helpers/full-assistant.mjs";

const git = (cwd, ...args) =>
  execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

function snapshot(directory) {
  const entries = [];
  const walk = (current) => {
    for (const entry of fs
      .readdirSync(current, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name))) {
      const target = path.join(current, entry.name);
      entries.push(path.relative(directory, target) + ":" + (entry.isDirectory() ? "d" : "f"));
      if (entry.isDirectory()) walk(target);
    }
  };
  walk(directory);
  return entries;
}

/** macOS temp directories resolve through /private, so compare against the real path. */
const real = (value) => fs.realpathSync(value);
/** A folder that does not exist yet: resolve its closest existing ancestor instead. */
const expectPath = (value) => path.join(real(path.dirname(value)), path.basename(value));

/** A shared definition plus a local directory that was never materialized by this device. */
async function legacy(t, options = {}) {
  const f = await assistantFixture(t);
  await f.pair();
  const repo = (await f.central("POST", "/repositories", { alias: "demo", remoteUrl: "" })).body;
  const created = await f.central(
    "POST",
    "/workspaces",
    {
      slug: options.slug || "legacy",
      repositories: [
        { repositoryId: repo.id, branch: "feature/test", fromRef: "main", mode: "worktree" },
      ],
    },
    { "Idempotency-Key": "definition" },
  );
  assert.equal(created.response.status, 201, JSON.stringify(created.body));
  const id = created.body.workspaceId;
  const directory = path.join(f.store.state.root, "cw-" + (options.slug || "legacy"));
  fs.mkdirSync(directory, { recursive: true });
  if (options.subdirectories !== false) {
    const demo = path.join(directory, "demo");
    fs.mkdirSync(demo);
    git(demo, "init", "-b", "feature/test");
    git(demo, "config", "user.name", "Test");
    git(demo, "config", "user.email", "test@localhost");
    fs.writeFileSync(path.join(demo, "file.txt"), "adopted\n");
    git(demo, "add", ".");
    git(demo, "commit", "-m", "initial");
  }
  const definition = (await f.central("GET", `/workspaces/${id}/definition`)).body;
  return { ...f, id, repo, directory, definition };
}

const item = (workspace) => ({
  workspaceId: workspace.id,
  slug: workspace.definition.slug,
  definitionRevision: workspace.definition.revision,
  aliases: workspace.definition.repositories.map((repo) => repo.alias),
});

test("a directory under the workbench root is adopted as a local copy", async (t) => {
  const f = await legacy(t);
  const before = snapshot(f.directory);
  const adopted = await f.local("POST", "/workspaces/adopt", { items: [item(f)] });
  assert.equal(adopted.response.statusCode, 200, JSON.stringify(adopted.body));
  assert.deepEqual(adopted.body.results, [
    { workspaceId: f.id, status: "adopted", directory: f.directory, foldersMissing: 0 },
  ]);
  assert.deepEqual(snapshot(f.directory), before, "adoption never writes to the user directory");

  const mounts = (await f.local("GET", "/workspaces")).body;
  assert.equal(mounts.length, 1);
  assert.equal(mounts[0].workspaceId, f.id);
  assert.equal(mounts[0].exists, true);
  assert.match(mounts[0].workspaceFile, /\.code-workspace$/);
  assert.deepEqual(mounts[0].aliases, ["demo"]);

  const rows = f.center.workbench.contexts
    .current()
    .db.prepare("SELECT workspace_id,state,revision FROM workspace_mounts")
    .all();
  assert.deepEqual(rows, [{ workspace_id: f.id, state: "ready", revision: f.definition.revision }]);

  const detail = (await f.local("GET", `/workspaces/${f.id}/local-detail`)).body;
  assert.deepEqual(detail.folders, [
    { name: "demo", path: real(path.join(f.directory, "demo")), exists: true },
  ]);
});

test("adoption is idempotent and never re-queues a receipt", async (t) => {
  const f = await legacy(t);
  assert.equal(
    (await f.local("POST", "/workspaces/adopt", { items: [item(f)] })).response.statusCode,
    200,
  );
  const sequence = f.store.state.mountSequence;
  const receipts = Object.keys(f.store.state.mountReceipts).length;
  const again = await f.local("POST", "/workspaces/adopt", { items: [item(f)] });
  assert.deepEqual(again.body.results, [
    { workspaceId: f.id, status: "ready", directory: f.directory },
  ]);
  assert.equal(f.store.state.mountSequence, sequence);
  assert.equal(Object.keys(f.store.state.mountReceipts).length, receipts);
});

test("adoption reports missing repository folders without rejecting the directory", async (t) => {
  const f = await legacy(t, { subdirectories: false });
  const adopted = await f.local("POST", "/workspaces/adopt", { items: [item(f)] });
  assert.equal(adopted.body.results[0].status, "adopted");
  assert.equal(adopted.body.results[0].foldersMissing, 1);
  const detail = (await f.local("GET", `/workspaces/${f.id}/local-detail`)).body;
  assert.deepEqual(detail.folders, [
    { name: "demo", path: expectPath(path.join(f.directory, "demo")), exists: false },
  ]);
  const mount = (await f.local("GET", "/workspaces")).body[0];
  assert.equal(mount.exists, true);
});

test("adoption ignores slugs with no managed directory or an out-of-root symlink", async (t) => {
  const f = await legacy(t);
  const missing = await f.local("POST", "/workspaces/adopt", {
    items: [{ ...item(f), slug: "absent" }],
  });
  assert.deepEqual(missing.body.results, [{ workspaceId: f.id, status: "not-found" }]);
  assert.deepEqual(f.store.state.mounts, {});

  fs.rmSync(f.directory, { recursive: true, force: true });
  const outside = path.join(f.directory, "..", "outside-" + Date.now());
  fs.mkdirSync(outside);
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.symlinkSync(outside, f.directory);
  const linked = await f.local("POST", "/workspaces/adopt", { items: [item(f)] });
  assert.deepEqual(linked.body.results, [{ workspaceId: f.id, status: "not-found" }]);
  assert.deepEqual(f.store.state.mounts, {});
});

test("an adopted copy without a .code-workspace document can still be removed", async (t) => {
  const f = await legacy(t);
  assert.equal(
    (await f.local("POST", "/workspaces/adopt", { items: [item(f)] })).response.statusCode,
    200,
  );
  const document = (f.store.state.mounts[`${f.keys.id}:${f.account.id}:${f.id}`] || {})
    .workspaceFile;
  assert.equal(fs.existsSync(document), false);
  const removed = await f.local("DELETE", `/workspaces/${f.id}`, {
    confirmation: f.definition.slug,
    // The fixture repository has no remote, so local commits always need the explicit discard.
    discardChanges: true,
  });
  assert.equal(removed.response.statusCode, 200, JSON.stringify(removed.body));
  assert.equal(removed.body.deleted, true);
  assert.equal(fs.existsSync(f.directory), false);
  assert.deepEqual(f.store.state.mounts, {});
  const rows = f.center.workbench.contexts
    .current()
    .db.prepare("SELECT state FROM workspace_mounts WHERE workspace_id=?")
    .get(f.id);
  assert.equal(rows.state, "removed");
});
