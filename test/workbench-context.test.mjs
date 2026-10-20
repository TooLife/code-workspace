import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  WorkbenchContextManager,
  createWorkbenchContext,
} from "../apps/app-server/src/infrastructure/context.ts";
import { openDatabase } from "../apps/app-server/src/infrastructure/database.ts";
import { JobQueue } from "../apps/app-server/src/modules/jobs/queue.ts";

const tools = { vscode: "code", cursor: "cursor", claude: "claude", codex: "codex" };

function settings(parentFolder) {
  return {
    parentFolder,
    catalogFile: path.join(parentFolder, "repos.yaml"),
    workspaceSources: [],
    tools,
  };
}

function fakeContext(parent) {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-context-fake-"));
  const db = openDatabase(dataDirectory);
  let closePromise;
  const context = {
    parent,
    dataDirectory,
    reportsDirectory: path.join(dataDirectory, "reports"),
    db,
    queue: new JobQueue(db),
    closed: 0,
    reindex: () => ({ catalog: { parent, base: "origin/main", repos: [] }, workspaces: [] }),
    close() {
      closePromise ??= Promise.resolve().then(() => {
        context.closed += 1;
        db.close();
      });
      return closePromise;
    },
  };
  return context;
}

function errorWithCode(code) {
  return (error) => error?.code === code;
}

function indexedRoot(prefix, workspaceName, sentinelContent) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const workspaceDirectory = path.join(parent, workspaceName);
  const workspaceFile = path.join(workspaceDirectory, `${workspaceName}.code-workspace`);
  const workspaceContent = JSON.stringify({
    folders: [],
    settings: { "codeWorkspace.description": workspaceName },
  });
  const sentinelFile = path.join(parent, `${workspaceName}.sentinel`);
  fs.mkdirSync(workspaceDirectory);
  fs.writeFileSync(workspaceFile, workspaceContent);
  fs.writeFileSync(sentinelFile, sentinelContent);
  return { parent, workspaceFile, workspaceContent, sentinelFile, sentinelContent };
}

test("context switch waits for jobs and rolls back failed candidates", async () => {
  const created = [];
  const first = fakeContext("/a");
  created.push(first);
  const manager = new WorkbenchContextManager(first, async (nextSettings) => {
    if (nextSettings.parentFolder === "/broken") throw new Error("candidate failed");
    const candidate = fakeContext(nextSettings.parentFolder);
    created.push(candidate);
    return candidate;
  });

  let release;
  let markStarted;
  const started = new Promise((resolve) => {
    markStarted = resolve;
  });
  first.queue.create(
    "write",
    {},
    () =>
      new Promise((resolve) => {
        release = resolve;
        markStarted();
      }),
  );
  await started;

  let switched = false;
  const switching = manager
    .switchTo(settings("/b"), () => {
      assert.equal(manager.current(), first);
      assert.equal(first.closed, 0);
    })
    .then((context) => {
      switched = true;
      return context;
    });

  assert.throws(
    () => manager.forWrite(),
    (error) => error?.code === "WORKBENCH_SWITCHING",
  );
  assert.equal(manager.current(), first);
  await Promise.resolve();
  assert.equal(switched, false);

  release();
  const second = await switching;
  assert.equal(second.parent, "/b");
  assert.equal(manager.current(), second);
  assert.equal(first.closed, 1);
  assert.equal(manager.forWrite(), second);

  await assert.rejects(
    manager.switchTo(settings("/broken"), () => undefined),
    /candidate failed/,
  );
  assert.equal(manager.current(), second);
  assert.equal(manager.forWrite(), second);

  let rejectedCandidate;
  await assert.rejects(
    manager.switchTo(settings("/persist-broken"), () => {
      rejectedCandidate = created.at(-1);
      throw new Error("persist failed");
    }),
    /persist failed/,
  );
  assert.equal(manager.current(), second);
  assert.equal(rejectedCandidate.closed, 1);
  assert.equal(second.closed, 0);

  await manager.close();
  await manager.close();
  assert.equal(second.closed, 1);
  for (const context of created) fs.rmSync(context.dataDirectory, { recursive: true, force: true });
});

test("switch pauses a previously acquired context and resumes it after rollback", async (t) => {
  const first = fakeContext("/a");
  const manager = new WorkbenchContextManager(first, async () => {
    throw new Error("candidate failed");
  });
  const old = manager.forWrite();
  let release;
  let markStarted;
  const started = new Promise((resolve) => {
    markStarted = resolve;
  });
  old.queue.create(
    "blocking",
    {},
    () =>
      new Promise((resolve) => {
        release = resolve;
        markStarted();
      }),
  );
  await started;
  const cancelDuringSwitch = old.queue.create("pending-cancel", {}, async () => undefined);

  const switching = manager.switchTo(settings("/broken"), () => undefined);
  switching.catch(() => undefined);
  let releaseAfterRollback;
  t.after(async () => {
    release?.();
    releaseAfterRollback?.();
    await switching.catch(() => undefined);
    await manager.close().catch(() => undefined);
    fs.rmSync(first.dataDirectory, { recursive: true, force: true });
  });

  assert.throws(
    () => old.queue.create("late", {}, async () => undefined),
    errorWithCode("JOB_QUEUE_PAUSED"),
  );
  assert.throws(() => old.queue.cancel(cancelDuringSwitch), errorWithCode("JOB_QUEUE_PAUSED"));
  release();
  await assert.rejects(switching, /candidate failed/);

  let resumed = false;
  old.queue.create("after-rollback", {}, async () => {
    resumed = true;
  });
  await old.queue.whenIdle();
  assert.equal(resumed, true);

  let markAfterRollbackStarted;
  const afterRollbackStarted = new Promise((resolve) => {
    markAfterRollbackStarted = resolve;
  });
  old.queue.create(
    "blocking-after-rollback",
    {},
    () =>
      new Promise((resolve) => {
        releaseAfterRollback = resolve;
        markAfterRollbackStarted();
      }),
  );
  const cancelAfterRollback = old.queue.create("cancel-after-rollback", {}, async () => undefined);
  await afterRollbackStarted;
  assert.equal(old.queue.cancel(cancelAfterRollback), true);
  releaseAfterRollback();
  await old.queue.whenIdle();
  assert.equal(old.queue.get(cancelAfterRollback).state, "cancelled");
});

test("async persistence rejection closes the candidate and restores the old queue", async () => {
  const contexts = [fakeContext("/a")];
  const first = contexts[0];
  const manager = new WorkbenchContextManager(first, async (nextSettings) => {
    const candidate = fakeContext(nextSettings.parentFolder);
    contexts.push(candidate);
    return candidate;
  });
  const persistence = Promise.reject(new Error("async persist failed"));
  persistence.catch(() => undefined);

  await assert.rejects(
    manager.switchTo(settings("/b"), () => persistence),
    /async persist failed/,
  );
  assert.equal(manager.current(), first);
  assert.equal(first.closed, 0);
  assert.equal(contexts[1].closed, 1);

  let accepted = false;
  first.queue.create("after-rollback", {}, async () => {
    accepted = true;
  });
  await first.queue.whenIdle();
  assert.equal(accepted, true);

  await manager.close();
  for (const context of contexts)
    fs.rmSync(context.dataDirectory, { recursive: true, force: true });
});

test("manager close blocks APIs and waits for a running job before closing", async (t) => {
  const first = fakeContext("/a");
  const manager = new WorkbenchContextManager(first, async (nextSettings) =>
    fakeContext(nextSettings.parentFolder),
  );
  let release;
  let markStarted;
  const started = new Promise((resolve) => {
    markStarted = resolve;
  });
  first.queue.create(
    "blocking",
    {},
    () =>
      new Promise((resolve) => {
        release = resolve;
        markStarted();
      }),
  );
  await started;

  const closing = manager.close();
  t.after(async () => {
    release?.();
    await closing.catch(() => undefined);
    fs.rmSync(first.dataDirectory, { recursive: true, force: true });
  });

  assert.throws(() => manager.forWrite(), errorWithCode("WORKBENCH_CLOSED"));
  await assert.rejects(
    manager.switchTo(settings("/b"), () => undefined),
    errorWithCode("WORKBENCH_CLOSED"),
  );
  await Promise.resolve();
  assert.equal(first.closed, 0);

  release();
  await closing;
  assert.equal(first.closed, 1);
  assert.throws(
    () => first.queue.create("after-close", {}, async () => undefined),
    errorWithCode("JOB_QUEUE_PAUSED"),
  );
  assert.throws(() => manager.forWrite(), errorWithCode("WORKBENCH_CLOSED"));
});

test("close racing with a switch closes the final active context", async () => {
  const contexts = [fakeContext("/a")];
  const first = contexts[0];
  const manager = new WorkbenchContextManager(first, async (nextSettings) => {
    const candidate = fakeContext(nextSettings.parentFolder);
    contexts.push(candidate);
    return candidate;
  });
  let release;
  let markStarted;
  const started = new Promise((resolve) => {
    markStarted = resolve;
  });
  first.queue.create(
    "blocking",
    {},
    () =>
      new Promise((resolve) => {
        release = resolve;
        markStarted();
      }),
  );
  await started;

  const switching = manager.switchTo(settings("/b"), () => undefined);
  const closing = manager.close();
  release();
  const candidate = await switching;
  await closing;

  assert.equal(manager.current(), candidate);
  assert.equal(first.closed, 1);
  assert.equal(candidate.closed, 1);
  assert.throws(() => manager.forWrite(), errorWithCode("WORKBENCH_CLOSED"));
  await assert.rejects(
    manager.switchTo(settings("/c"), () => undefined),
    errorWithCode("WORKBENCH_CLOSED"),
  );
  for (const context of contexts)
    fs.rmSync(context.dataDirectory, { recursive: true, force: true });
});

test("whenIdle covers a failed job and the jobs queued after it", async () => {
  const context = fakeContext("/queue");
  let releaseFailure;
  let markStarted;
  const started = new Promise((resolve) => {
    markStarted = resolve;
  });
  const failedId = context.queue.create("fails", {}, async () => {
    markStarted();
    await new Promise((resolve) => {
      releaseFailure = resolve;
    });
    throw new Error("expected job failure");
  });
  let followingRan = false;
  const followingId = context.queue.create("following", {}, async () => {
    followingRan = true;
  });
  await started;

  let idle = false;
  const drained = context.queue.whenIdle().then(() => {
    idle = true;
  });
  await Promise.resolve();
  assert.equal(idle, false);
  releaseFailure();
  await drained;

  assert.equal(followingRan, true);
  assert.equal(context.queue.get(failedId).state, "failed");
  assert.equal(context.queue.get(followingId).state, "succeeded");
  await context.close();
  fs.rmSync(context.dataDirectory, { recursive: true, force: true });
});

test("created context indexes workspaces and closes owned resources idempotently", async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-context-real-"));
  const workspaceDirectory = path.join(parent, "cw-demo");
  fs.mkdirSync(workspaceDirectory);
  fs.writeFileSync(
    path.join(workspaceDirectory, "cw-demo.code-workspace"),
    JSON.stringify({ folders: [], settings: { "codeWorkspace.description": "Demo" } }),
  );

  let watcherClosed = 0;
  const watcher = {
    on() {
      return watcher;
    },
    async close() {
      watcherClosed += 1;
    },
  };
  const context = await createWorkbenchContext({
    settings: settings(parent),
    watcherFactory: () => watcher,
  });
  assert.equal(context.parent, parent);
  assert.equal(context.reindex().workspaces.length, 1);
  assert.equal(context.db.prepare("SELECT COUNT(*) AS count FROM workspaces").get().count, 1);

  await context.close();
  await context.close();
  assert.equal(watcherClosed, 1);
  assert.throws(() => context.db.prepare("SELECT 1"));
  fs.rmSync(parent, { recursive: true, force: true });
});

test("real contexts isolate workspace indexes and preserve user files", async () => {
  const rootA = indexedRoot("cwm-context-a-", "cw-alpha", "sentinel-alpha\n");
  const rootB = indexedRoot("cwm-context-b-", "cw-beta", "sentinel-beta\n");
  let contextA;
  let contextB;

  try {
    contextA = await createWorkbenchContext({ settings: settings(rootA.parent), watch: false });
    contextB = await createWorkbenchContext({ settings: settings(rootB.parent), watch: false });

    assert.equal(contextA.dataDirectory, path.join(rootA.parent, ".workbench"));
    assert.equal(contextB.dataDirectory, path.join(rootB.parent, ".workbench"));
    assert.notEqual(contextA.dataDirectory, contextB.dataDirectory);
    assert.deepEqual(
      contextA.db.prepare("SELECT workspace_file FROM workspaces ORDER BY workspace_file").all(),
      [{ workspace_file: rootA.workspaceFile }],
    );
    assert.deepEqual(
      contextB.db.prepare("SELECT workspace_file FROM workspaces ORDER BY workspace_file").all(),
      [{ workspace_file: rootB.workspaceFile }],
    );

    contextA.reindex();
    contextB.reindex();
    await contextA.close();
    await contextB.close();

    for (const fixture of [rootA, rootB]) {
      assert.equal(fs.existsSync(fixture.sentinelFile), true);
      assert.equal(fs.readFileSync(fixture.sentinelFile, "utf8"), fixture.sentinelContent);
      assert.equal(fs.existsSync(fixture.workspaceFile), true);
      assert.equal(fs.readFileSync(fixture.workspaceFile, "utf8"), fixture.workspaceContent);
    }
  } finally {
    await contextA?.close().catch(() => undefined);
    await contextB?.close().catch(() => undefined);
    fs.rmSync(rootA.parent, { recursive: true, force: true });
    fs.rmSync(rootB.parent, { recursive: true, force: true });
  }
});

test("context creation closes allocated database and watcher after partial initialization failure", async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-context-partial-"));
  let allocatedDatabase;
  let watcherClosed = 0;
  const watcher = {
    on() {
      throw new Error("watch registration failed");
    },
    async close() {
      watcherClosed += 1;
    },
  };
  let unexpectedContext;
  let creationError;

  try {
    unexpectedContext = await createWorkbenchContext({
      settings: settings(parent),
      openDatabase: (dataDirectory) => {
        allocatedDatabase = openDatabase(dataDirectory);
        return allocatedDatabase;
      },
      watcherFactory: () => watcher,
    });
  } catch (error) {
    creationError = error;
  }
  await unexpectedContext?.close();

  assert.match(String(creationError), /watch registration failed/);
  assert.equal(watcherClosed, 1);
  assert.throws(() => allocatedDatabase.prepare("SELECT 1"));
  fs.rmSync(parent, { recursive: true, force: true });
});
