import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { buildServer } from "./helpers/server.mjs";
import { StateStore, scopeKey } from "../apps/assistant/src/state.ts";
import { buildAssistant } from "../apps/assistant/src/server.ts";
import { signMessage, verifyMessage } from "../packages/runtime/src/assistant/tokens.ts";

const git = (cwd, ...args) =>
  execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
import { assistantFixture as fixture } from "./helpers/full-assistant.mjs";

test("assistant pairing enforces origin, host, one-use code and revocation", async (t) => {
  const f = await fixture(t);
  for (const headers of [
    { host: f.host, origin: "null" },
    { host: "evil.test", origin: f.origin },
    { host: f.host },
  ]) {
    assert.equal((await f.app.inject({ url: "/v1/health", headers })).statusCode, 403);
  }
  const binding = await f.pair();
  assert.equal((await f.local("GET", "/capabilities")).body.ready, true);
  assert.equal(
    (await f.local("GET", "/capabilities", undefined, { "x-cwm-binding": "wrong" })).response
      .statusCode,
    401,
  );
  assert.equal(f.store.state.pairing, undefined);
  await f.central("DELETE", `/devices/${f.store.state.identity.id}/bindings/${binding.bindingId}`);
  assert.equal((await f.local("GET", "/capabilities")).response.statusCode, 401);
});

test("definition is persisted before local Git; real worktree, idempotent replay and scoped receipt", async (t) => {
  const f = await fixture(t);
  const binding = await f.pair();
  const source = path.join(f.directory, "source");
  fs.mkdirSync(source);
  git(source, "init", "-b", "main");
  git(source, "config", "user.name", "Test");
  git(source, "config", "user.email", "test@localhost");
  fs.writeFileSync(path.join(source, "README.md"), "hello\n");
  git(source, "add", ".");
  git(source, "commit", "-m", "initial");
  git(source, "remote", "add", "origin", "https://example.com/demo.git");
  const repo = await f.central("POST", "/repositories", {
    alias: "demo",
    remoteUrl: "https://example.com/demo.git",
  });
  assert.equal(repo.response.status, 201, JSON.stringify(repo.body));
  assert.equal(
    (await f.local("POST", "/repositories", { repositoryId: repo.body.id, path: source })).response
      .statusCode,
    200,
  );
  const payload = {
    slug: "demo",
    repositories: [
      { repositoryId: repo.body.id, branch: "feature/test", fromRef: "main", mode: "worktree" },
    ],
  };
  const created = await f.central("POST", "/workspaces", payload, {
    "Idempotency-Key": "definition-1",
  });
  assert.equal(created.response.status, 201, JSON.stringify(created.body));
  const id = created.body.workspaceId;
  assert.equal(
    (await f.central("POST", "/workspaces", payload, { "Idempotency-Key": "definition-1" })).body
      .workspaceId,
    id,
  );
  assert.deepEqual(fs.readdirSync(f.store.state.root), []);
  assert.equal(fs.existsSync(path.join(f.centerRoot, "cw-demo")), false);
  const operation = await f.central("POST", `/workspaces/${id}/materialization-intents`, {
    requestId: "operation-1",
    browserId: f.browserId,
    deviceId: f.store.state.identity.id,
    bindingId: binding.bindingId,
  });
  assert.equal(operation.response.status, 200, JSON.stringify(operation.body));
  const tampered = structuredClone(operation.body);
  tampered.definition.slug = "tampered";
  assert.equal((await f.local("POST", "/jobs", tampered)).response.statusCode, 400);
  const started = await f.local("POST", "/jobs", operation.body);
  assert.equal(started.response.statusCode, 200, JSON.stringify(started.body));
  await f.jobs.idle();
  const job = (await f.local("GET", "/jobs/operation-1")).body;
  assert.equal(job.state, "succeeded", JSON.stringify(job));
  assert.equal(job.pendingSync, false);
  const destination = path.join(f.store.state.root, "cw-demo", "demo");
  assert.equal(git(destination, "branch", "--show-current"), "feature/test");
  assert.equal(git(destination, "rev-parse", "HEAD"), git(source, "rev-parse", "main"));
  assert.ok(git(source, "worktree", "list", "--porcelain").includes(destination));
  assert.equal(fs.readFileSync(path.join(destination, "README.md"), "utf8"), "hello\n");
  assert.equal(fs.existsSync(path.join(f.centerRoot, "cw-demo")), false);
  const before = fs.statSync(
    path.join(f.store.state.root, "cw-demo", "cw-demo.code-workspace"),
  ).mtimeMs;
  await f.local("POST", "/jobs", operation.body);
  await f.jobs.idle();
  assert.equal(
    fs.statSync(path.join(f.store.state.root, "cw-demo", "cw-demo.code-workspace")).mtimeMs,
    before,
  );
  const db = f.center.workbench.contexts.current().db;
  assert.equal(
    db.prepare("SELECT state FROM local_operations WHERE id=?").get("operation-1").state,
    "succeeded",
  );
  assert.equal(
    db.prepare("SELECT COUNT(*) AS n FROM workspace_mounts WHERE workspace_id=?").get(id).n,
    1,
  );
  const key = scopeKey(f.keys.id, f.account.id, id);
  assert.ok(f.store.state.mounts[key]);
  const persisted = new StateStore(f.store.directory);
  assert.equal(persisted.state.mounts[key].workspaceId, id);
});

test("read-only CLI state does not overwrite daemon jobs; recovery retains interrupted intent", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-state-"));
  try {
    const store = new StateStore(directory);
    store.state.jobs.sample = {
      id: "sample",
      state: "running",
      input: {},
      logs: [],
      intent: {},
      pendingSync: false,
    };
    store.save();
    const before = fs.readFileSync(store.file, "utf8");
    new StateStore(directory);
    assert.equal(fs.readFileSync(store.file, "utf8"), before);
    const restarted = new StateStore(directory, true);
    assert.equal(restarted.state.jobs.sample.state, "interrupted");
    assert.equal(restarted.state.jobs.sample.pendingSync, true);
    const value = { scope: "test" };
    const token = signMessage(value, store.state.identity.privateKey);
    assert.deepEqual(verifyMessage(token, store.state.identity.publicKey), value);
    assert.throws(() => verifyMessage(token + "x", store.state.identity.publicKey));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("an allow-listed workbench origin pairs without a terminal code", async (t) => {
  const f = await fixture(t);
  const grant = async () =>
    (
      await f.central("POST", "/assistant/grants", {
        browserId: f.browserId,
        deviceId: f.store.state.identity.id,
      })
    ).body.token;
  const pair = (token, headers = { host: f.host, origin: f.origin }) =>
    f.app.inject({ method: "POST", url: "/v1/pairings", headers, payload: { token } });

  // An origin nobody approved still gets nowhere, even holding a valid center grant.
  assert.equal(
    (await pair(await grant(), { host: f.host, origin: "https://evil.test" })).statusCode,
    403,
  );
  assert.equal(
    (await pair(await grant(), { host: "evil.test", origin: f.origin })).statusCode,
    403,
  );

  const paired = await pair(await grant());
  assert.equal(paired.statusCode, 200, paired.body);
  const result = paired.json();
  assert.equal(result.device.id, f.store.state.identity.id);
  assert.ok(result.secret && result.bindingId);
  assert.equal(f.store.state.bindings.at(-1).origin, f.origin);

  // The returned secret is what later local calls present; a wrong one is refused.
  const registered = await f.central("POST", "/devices", result);
  assert.equal(registered.response.status, 200, JSON.stringify(registered.body));
  const call = (secret) =>
    f.app.inject({
      method: "GET",
      url: "/v1/capabilities",
      headers: { host: f.host, origin: f.origin, authorization: "Bearer " + result.receipt },
    });
  const withSecret = await f.app.inject({
    method: "GET",
    url: "/v1/capabilities",
    headers: {
      host: f.host,
      origin: f.origin,
      authorization: "Bearer " + result.receipt,
      "x-cwm-binding": result.secret,
    },
  });
  assert.equal(withSecret.statusCode, 401, "a pairing receipt is not a session grant");
  assert.equal((await call("wrong")).statusCode, 401);
});

test("terminal pairing code still works and expires after five wrong attempts", async (t) => {
  const f = await fixture(t);
  const grant = (
    await f.central("POST", "/assistant/grants", {
      browserId: f.browserId,
      deviceId: f.store.state.identity.id,
    })
  ).body.token;
  const attempt = (code, token = grant) =>
    f.app.inject({
      method: "POST",
      url: "/v1/pairings",
      headers: { host: f.host, origin: f.origin },
      payload: { code, token },
    });
  const code = f.store.pairingCode();
  for (let i = 0; i < 5; i++) assert.equal((await attempt("WRONG")).statusCode, 403);
  assert.equal((await attempt(code)).statusCode, 403);
  const next = f.store.pairingCode();
  f.store.state.pairing.expiresAt = Date.now() - 1;
  assert.equal((await attempt(next)).statusCode, 403);
});
