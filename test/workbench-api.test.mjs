import { attachAssistant } from "./helpers/assistant.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { buildServer } from "./helpers/server.mjs";
import { createVersion } from "./helpers/releases.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function listenOnLoopback(app) {
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  assert.ok(address && typeof address === "object");
  return address.port;
}

function readJobEvents(port, jobId, onData) {
  return new Promise((resolve, reject) => {
    let body = "";
    let settled = false;
    let request;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      callback(value);
    };
    const timeout = setTimeout(() => {
      finish(reject, new Error(`SSE response did not close for job ${jobId}`));
      request?.destroy();
    }, 1000);
    request = http.get(
      { host: "127.0.0.1", port, path: `/api/jobs/${jobId}/events` },
      (response) => {
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          body += chunk;
          onData?.(body);
        });
        response.on("end", () => finish(resolve, { statusCode: response.statusCode, body }));
        response.on("error", (error) => finish(reject, error));
      },
    );
    request.on("error", (error) => finish(reject, error));
  });
}

test("local API persists an immutable BLOCKED integrity report for conflicting release branches", async (t) => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-api-"));
  let app;
  t.after(async () => {
    await app?.close();
    fs.rmSync(parent, { recursive: true, force: true });
  });
  const repoPath = path.join(parent, "repo-core");
  fs.mkdirSync(repoPath);
  const git = (...args) =>
    execFileSync(
      "git",
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@localhost",
        "-C",
        repoPath,
        ...args,
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
  git("init", "-b", "production");
  fs.writeFileSync(path.join(repoPath, "README"), "base\n");
  git("add", "README");
  git("commit", "-m", "base");
  git("checkout", "-b", "feature/201");
  fs.writeFileSync(path.join(repoPath, "README"), "feature\n");
  git("commit", "-am", "feature");
  git("branch", "staging");
  git("checkout", "production");
  fs.writeFileSync(path.join(repoPath, "README"), "production\n");
  git("commit", "-am", "production");
  git("remote", "add", "origin", repoPath);
  fs.writeFileSync(
    path.join(parent, "repos.yaml"),
    `parent: "${parent}"\nbase: main\nrepos:\n  repo-core:\n    path: "${repoPath}"\n`,
  );
  app = await buildServer({ parent, projectRoot, auth: false, watch: false });

  const repositories = (await app.inject({ method: "GET", url: "/api/repositories" })).json();
  assert.equal(repositories.length, 1);

  const requirementResponse = await app.inject({
    method: "POST",
    url: "/api/requirements",
    payload: {
      key: "REQ-201",
      title: "API audit loop",
      acceptanceItems: [{ content: "Workspace can open" }],
      repositories: [{ repositoryId: repositories[0].id, branch: "feature/201", mode: "worktree" }],
    },
  });
  assert.equal(requirementResponse.statusCode, 201);
  const requirement = requirementResponse.json();

  const unconfirmed = await app.inject({
    method: "POST",
    url: "/api/versions",
    payload: { name: "v2.1.0", requirementIds: [requirement.id] },
  });
  assert.equal(unconfirmed.statusCode, 409, unconfirmed.body);
  assert.match(unconfirmed.json().error, /重新预览/);
  assert.deepEqual((await app.inject({ method: "GET", url: "/api/versions" })).json(), []);
  const version = await createVersion(app, {
    releaseDate: "2026-10-20",
    requirementIds: [requirement.id],
  });

  const helper = await attachAssistant(app, parent);
  t.after(() => helper.app.close());
  const input = (await app.inject({ url: `/api/versions/${version.id}/audit-input` })).json();
  const auditResponse = await helper.local("POST", "/reviews", { ...input, id: "audit-fixture" });
  assert.equal(auditResponse.statusCode, 200, auditResponse.body);
  await helper.jobs.idle();
  const job = (await helper.local("GET", "/jobs/audit-fixture")).json();
  assert.equal(job.state, "succeeded", JSON.stringify(job));
  const saved = await app.inject({
    method: "POST",
    url: `/api/versions/${version.id}/local-reports`,
    payload: job.result,
  });
  assert.equal(saved.statusCode, 200, saved.body);

  const reportResponse = await app.inject({
    method: "GET",
    url: `/api/versions/${version.id}/report`,
  });
  assert.equal(reportResponse.statusCode, 200);
  const report = reportResponse.json();
  assert.equal(report.result, "BLOCKED");
  assert.equal(report.snapshot.type, "release-integrity");
  assert.equal(report.snapshot.results.length, 1);
  const reviewed = report.snapshot.results[0];
  assert.equal(reviewed.status, "CONFLICT");
  assert.equal(reviewed.refs.production, git("rev-parse", "production"));
  assert.equal(reviewed.refs.staging, git("rev-parse", "staging"));
  assert.equal(reviewed.branches[0].status, "COVERED");
  assert.match(report.reportMd, /staging 合入 production 存在冲突/);
  const runDirectory = path.dirname(job.result.workspaceFile);
  const snapshotFile = path.join(runDirectory, "snapshot.json");
  const markdownFile = path.join(runDirectory, "report.md");
  const frozenSnapshot = fs.readFileSync(snapshotFile, "utf8");
  assert.deepEqual(JSON.parse(frozenSnapshot), job.result.snapshot);
  assert.equal(report.snapshot.workspaceFile, undefined);
  assert.equal(fs.readFileSync(markdownFile, "utf8"), job.result.report);

  const edited = await app.inject({
    method: "PATCH",
    url: `/api/requirements/${requirement.id}`,
    payload: { title: "Changed after review" },
  });
  assert.equal(edited.statusCode, 200, edited.body);
  const historical = await app.inject({
    method: "GET",
    url: `/api/versions/${version.id}/report`,
  });
  assert.equal(historical.statusCode, 200, historical.body);
  assert.deepEqual(historical.json(), report);
  assert.equal(fs.readFileSync(snapshotFile, "utf8"), frozenSnapshot);
  assert.equal(fs.readFileSync(markdownFile, "utf8"), job.result.report);
  const history = await app.inject({
    method: "GET",
    url: `/api/versions/${version.id}/integrity-reports`,
  });
  assert.equal(history.statusCode, 200, history.body);
  assert.equal(history.json()[0].stale, true);
  assert.equal(history.json()[0].analysis.requirements[0].title, "API audit loop");
});

test("local API rejects a non-loopback Host", async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-security-"));
  const app = await buildServer({ parent, projectRoot, auth: false, watch: false });
  const response = await app.inject({
    method: "GET",
    url: "/api/health",
    headers: { host: "example.com" },
  });
  assert.equal(response.statusCode, 403);
  await app.close();
});

test("job SSE closes and cleans up for succeeded, failed, and cancelled snapshots", async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-job-sse-terminal-"));
  const app = await buildServer({ parent, projectRoot, auth: false, watch: false });
  const queue = app.workbench.contexts.current().queue;
  const succeeded = queue.create("test.succeeded", {}, async () => ({ ok: true }));
  const failed = queue.create("test.failed", {}, async () => {
    throw new Error("expected failure");
  });
  await queue.whenIdle();
  const cancelled = queue.create("test.cancelled", {}, async () => ({ unexpected: true }));
  assert.equal(queue.cancel(cancelled), true);
  await queue.whenIdle();
  const port = await listenOnLoopback(app);

  try {
    for (const [jobId, state] of [
      [succeeded, "succeeded"],
      [failed, "failed"],
      [cancelled, "cancelled"],
    ]) {
      const response = await readJobEvents(port, jobId);
      assert.equal(response.statusCode, 200);
      assert.ok(response.body.includes(`"state":"${state}"`));
      assert.equal(queue.events.listenerCount(jobId), 0);
    }
  } finally {
    await app.close();
  }
});

test("job SSE closes and cleans up when a pending job is cancelled after subscribing", async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-job-sse-cancel-"));
  const app = await buildServer({ parent, projectRoot, auth: false, watch: false });
  const queue = app.workbench.contexts.current().queue;
  let markBlockerStarted;
  let releaseBlocker;
  const blockerStarted = new Promise((resolve) => {
    markBlockerStarted = resolve;
  });
  const blocker = new Promise((resolve) => {
    releaseBlocker = resolve;
  });
  queue.create("test.blocker", {}, async () => {
    markBlockerStarted();
    await blocker;
  });
  await blockerStarted;
  const jobId = queue.create("test.cancel-after-subscribe", {}, async () => ({ unexpected: true }));
  const port = await listenOnLoopback(app);
  let cancelled = false;

  try {
    const response = await readJobEvents(port, jobId, (body) => {
      if (!cancelled && body.includes("event: snapshot")) {
        cancelled = true;
        assert.equal(queue.cancel(jobId), true);
      }
    });
    assert.ok(response.body.includes('"state":"cancelled"'));
    assert.equal(queue.events.listenerCount(jobId), 0);
  } finally {
    releaseBlocker();
    await queue.whenIdle();
    await app.close();
  }
});

test("job SSE recovers a terminal transition in the subscription window", async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-job-sse-window-"));
  const app = await buildServer({ parent, projectRoot, auth: false, watch: false });
  const queue = app.workbench.contexts.current().queue;
  let markBlockerStarted;
  let releaseBlocker;
  const blockerStarted = new Promise((resolve) => {
    markBlockerStarted = resolve;
  });
  const blocker = new Promise((resolve) => {
    releaseBlocker = resolve;
  });
  queue.create("test.blocker", {}, async () => {
    markBlockerStarted();
    await blocker;
  });
  await blockerStarted;
  const jobId = queue.create("test.subscription-window", {}, async () => ({ unexpected: true }));
  const originalOn = queue.events.on;
  let cancellationSucceeded = false;
  queue.events.on = function (eventName, listener) {
    if (eventName === jobId) cancellationSucceeded = queue.cancel(jobId);
    return originalOn.call(this, eventName, listener);
  };
  const port = await listenOnLoopback(app);

  try {
    const response = await readJobEvents(port, jobId);
    assert.equal(cancellationSucceeded, true);
    assert.ok(response.body.includes('"state":"cancelled"'));
    assert.equal(queue.events.listenerCount(jobId), 0);
  } finally {
    queue.events.on = originalOn;
    releaseBlocker();
    await queue.whenIdle();
    await app.close();
  }
});
