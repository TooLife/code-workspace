import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { buildServer } from "../apps/local-server/src/server.ts";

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
    request = http.get({ host: "127.0.0.1", port, path: `/api/jobs/${jobId}/events` }, (response) => {
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        body += chunk;
        onData?.(body);
      });
      response.on("end", () => finish(resolve, { statusCode: response.statusCode, body }));
      response.on("error", (error) => finish(reject, error));
    });
    request.on("error", (error) => finish(reject, error));
  });
}

test("local API persists a requirement and produces an immutable FAIL version report", async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-api-"));
  const repoPath = path.join(parent, "repo-core");
  fs.mkdirSync(repoPath);
  fs.writeFileSync(path.join(parent, "repos.yaml"), `parent: "${parent}"\nbase: main\nrepos:\n  repo-core:\n    path: "${repoPath}"\n`);
  const app = await buildServer({ parent, projectRoot, auth: false, watch: false });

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

  const versionResponse = await app.inject({
    method: "POST",
    url: "/api/versions",
    payload: { name: "v2.1.0", requirementIds: [requirement.id] },
  });
  assert.equal(versionResponse.statusCode, 201);
  const version = versionResponse.json();

  const auditResponse = await app.inject({ method: "POST", url: `/api/versions/${version.id}/audits`, payload: {} });
  assert.equal(auditResponse.statusCode, 202);
  const { jobId } = auditResponse.json();
  let job;
  for (let index = 0; index < 50; index += 1) {
    job = (await app.inject({ method: "GET", url: `/api/jobs/${jobId}` })).json();
    if (job.state === "succeeded" || job.state === "failed") break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(job.state, "succeeded");

  const reportResponse = await app.inject({ method: "GET", url: `/api/versions/${version.id}/report` });
  assert.equal(reportResponse.statusCode, 200);
  const report = reportResponse.json();
  assert.equal(report.result, "FAIL");
  assert.deepEqual(report.findings.map((finding) => finding.kind), ["missing_workspace", "unchecked_acceptance"]);
  assert.match(report.reportMd, /版本报告：v2\.1\.0/);
  assert.ok(fs.readdirSync(path.join(parent, ".workbench", "reports")).some((name) => name.endsWith(".json")));

  await app.close();
});

test("local API rejects a non-loopback Host", async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-security-"));
  const app = await buildServer({ parent, projectRoot, auth: false, watch: false });
  const response = await app.inject({ method: "GET", url: "/api/health", headers: { host: "example.com" } });
  assert.equal(response.statusCode, 403);
  await app.close();
});

test("job SSE closes and cleans up for succeeded, failed, and cancelled snapshots", async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-job-sse-terminal-"));
  const app = await buildServer({ parent, projectRoot, auth: false, watch: false });
  const queue = app.workbench.contexts.current().queue;
  const succeeded = queue.create("test.succeeded", {}, async () => ({ ok: true }));
  const failed = queue.create("test.failed", {}, async () => { throw new Error("expected failure"); });
  await queue.whenIdle();
  const cancelled = queue.create("test.cancelled", {}, async () => ({ unexpected: true }));
  assert.equal(queue.cancel(cancelled), true);
  await queue.whenIdle();
  const port = await listenOnLoopback(app);

  try {
    for (const [jobId, state] of [[succeeded, "succeeded"], [failed, "failed"], [cancelled, "cancelled"]]) {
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
  const blockerStarted = new Promise((resolve) => { markBlockerStarted = resolve; });
  const blocker = new Promise((resolve) => { releaseBlocker = resolve; });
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
  const blockerStarted = new Promise((resolve) => { markBlockerStarted = resolve; });
  const blocker = new Promise((resolve) => { releaseBlocker = resolve; });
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
