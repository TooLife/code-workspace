import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  compareSemver,
  detectRestartMode,
  executeUpdatePipeline,
  fetchAndInspectTag,
  fetchLatestGitHubRelease,
  isNewerVersion,
  isValidReleaseTag,
  normalizeGitHubSlugFromUrl,
  parseMigrationContent,
  probeBackendTopology,
  resolveNpmInvocation,
  runUpdatePreflight,
} from "../../client/runtime/index.ts";

function git(cwd, args) {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function createBareAndCloneFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-updater-test-"));
  const bare = path.join(root, "remote.git");
  const work = path.join(root, "work");
  fs.mkdirSync(bare, { recursive: true });
  fs.mkdirSync(work, { recursive: true });
  git(bare, ["init", "--bare", "-b", "main"]);
  git(work, ["init", "-b", "main"]);
  git(work, ["config", "user.name", "CWM Tester"]);
  git(work, ["config", "user.email", "tester@example.com"]);
  git(work, ["remote", "add", "origin", bare]);

  fs.writeFileSync(
    path.join(work, "package.json"),
    JSON.stringify({ name: "cwm", version: "0.1.0" }, null, 2),
  );
  fs.mkdirSync(path.join(work, "backend", "alembic", "versions"), { recursive: true });
  fs.writeFileSync(
    path.join(work, "backend", "alembic", "versions", "0001_init.py"),
    'revision = "0001"\n',
  );
  git(work, ["add", "."]);
  git(work, ["commit", "-m", "chore: initial 0.1.0"]);
  git(work, ["tag", "v0.1.0"]);
  git(work, ["push", "-u", "origin", "main", "--tags"]);

  // 在另一份临时目录推送 v0.2.0（含一个常规表结构迁移）
  const author = path.join(root, "author");
  execFileSync("git", ["clone", bare, author], { stdio: "ignore" });
  git(author, ["config", "user.name", "CWM Release"]);
  git(author, ["config", "user.email", "release@example.com"]);
  fs.writeFileSync(
    path.join(author, "package.json"),
    JSON.stringify({ name: "cwm", version: "0.2.0" }, null, 2),
  );
  fs.writeFileSync(
    path.join(author, "backend", "alembic", "versions", "0016_add_audit_col.py"),
    [
      '"""Add audit column for system updater.',
      "",
      "Revision ID: 0016",
      '"""',
      'revision: str = "0016"',
      "def upgrade() -> None:",
      '    op.add_column("chat_sessions", sa.Column("audit_tag", sa.String(64)))',
      "def downgrade() -> None:",
      '    op.drop_column("chat_sessions", "audit_tag")',
      "",
    ].join("\n"),
  );
  git(author, ["add", "."]);
  git(author, ["commit", "-m", "feat: release 0.2.0 with migration 0016"]);
  git(author, ["tag", "v0.2.0"]);
  git(author, ["push", "origin", "main", "--tags"]);

  return { root, bare, work, author };
}

test("SemVer 解析比较与标签白名单校验", () => {
  assert.equal(isNewerVersion("v0.2.0", "0.1.93"), true);
  assert.equal(isNewerVersion("0.1.93", "0.1.93"), false);
  assert.equal(isNewerVersion("0.1.92", "0.1.93"), false);
  assert.ok(compareSemver("0.2.0", "0.2.0-rc.1") > 0);
  assert.equal(isValidReleaseTag("v0.2.0"), true);
  assert.equal(isValidReleaseTag("0.2.0-beta.1"), true);
  assert.equal(isValidReleaseTag("v0.2.0; rm -rf /"), false);
  assert.equal(isValidReleaseTag("refs/heads/main"), false);
});

test("GitHub Release 查询支持 200、ETag 304、404 无 Release、403 限流与过滤 draft", async () => {
  let seenEtag = "";
  const okRes = await fetchLatestGitHubRelease({
    repo: "TooLife/code-workspace",
    etag: 'W/"abc"',
    fetchImpl: async (_url, init) => {
      seenEtag = init?.headers?.["If-None-Match"] || "";
      return new Response(
        JSON.stringify({
          tag_name: "v0.2.0",
          name: "v0.2.0",
          body: "## 更新内容\n- 新增自更新",
          html_url: "https://github.com/TooLife/code-workspace/releases/tag/v0.2.0",
          published_at: "2026-12-23T00:00:00Z",
          target_commitish: "main",
          draft: false,
          prerelease: false,
        }),
        { status: 200, headers: { etag: 'W/"def"' } },
      );
    },
  });
  assert.equal(seenEtag, 'W/"abc"');
  assert.equal(okRes.status, "ok");
  assert.equal(okRes.release.version, "0.2.0");
  assert.equal(okRes.etag, 'W/"def"');

  const notMod = await fetchLatestGitHubRelease({
    repo: "TooLife/code-workspace",
    etag: 'W/"def"',
    fetchImpl: async () => new Response(null, { status: 304 }),
  });
  assert.equal(notMod.status, "not_modified");

  const noRel = await fetchLatestGitHubRelease({
    repo: "TooLife/code-workspace",
    fetchImpl: async () => new Response(JSON.stringify({ message: "Not Found" }), { status: 404 }),
  });
  assert.equal(noRel.status, "no_releases");

  const limited = await fetchLatestGitHubRelease({
    repo: "TooLife/code-workspace",
    disableWebFallback: true,
    fetchImpl: async () =>
      new Response(JSON.stringify({ message: "API rate limit exceeded" }), {
        status: 403,
        headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1800000000" },
      }),
  });
  assert.equal(limited.status, "error");
  assert.equal(limited.rateLimited, true);

  const fallbackRes = await fetchLatestGitHubRelease({
    repo: "TooLife/code-workspace",
    fetchImpl: async (url) => {
      const target = String(url);
      if (target.startsWith("https://api.github.com/")) {
        return new Response(JSON.stringify({ message: "API rate limit exceeded" }), {
          status: 403,
          headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1800000000" },
        });
      }
      if (target.endsWith("/releases/latest")) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://github.com/TooLife/code-workspace/releases/tag/v0.2.1" },
        });
      }
      return new Response(
        `<feed><entry><title>v0.2.1</title><updated>2026-12-23T05:00:00Z</updated><link href="https://github.com/TooLife/code-workspace/releases/tag/v0.2.1"/><content type="html">&lt;p&gt;支持限流兜底检测&lt;/p&gt;</content></entry></feed>`,
        { status: 200 },
      );
    },
  });
  assert.equal(fallbackRes.status, "ok");
  assert.equal(fallbackRes.release.version, "0.2.1");
  assert.match(fallbackRes.release.body, /支持限流兜底检测/);
});

test("Alembic 迁移静态审查只扫描 upgrade()，不误报 downgrade() 的删除语句", () => {
  const safe = parseMigrationContent(
    "backend/alembic/versions/0016_add_col.py",
    [
      '"""Add safe column."""',
      'revision = "0016"',
      "def upgrade() -> None:",
      '    op.add_column("t", sa.Column("x", sa.String(32)))',
      "def downgrade() -> None:",
      '    op.drop_column("t", "x")',
    ].join("\n"),
  );
  assert.equal(safe.revision, "0016");
  assert.equal(safe.riskLevel, "normal");
  assert.deepEqual(safe.destructiveOps, []);

  const risky = parseMigrationContent(
    "backend/alembic/versions/0017_drop_legacy.py",
    [
      '"""Drop legacy column."""',
      'revision = "0017"',
      "def upgrade() -> None:",
      '    op.drop_column("t", "old_col")',
      '    op.alter_column("t", "price", type_=sa.Numeric(12, 2))',
      "def downgrade() -> None:",
      "    pass",
    ].join("\n"),
  );
  assert.equal(risky.riskLevel, "destructive");
  assert.equal(risky.destructiveOps.length, 2);
});

test("重启动模式检测、remote 解析与脏工作区前置拦截", async () => {
  assert.equal(detectRestartMode({ CWM_SUPERVISED: "1" }, "win32"), "launcher");
  assert.equal(detectRestartMode({ npm_lifecycle_event: "dev:client" }, "darwin"), "dev_watch");
  assert.equal(
    detectRestartMode({ XPC_SERVICE_NAME: "com.jason.code-workspace-manager" }, "darwin"),
    "launchd",
  );
  assert.equal(detectRestartMode({ XPC_SERVICE_NAME: "0" }, "darwin"), "detached");
  assert.equal(
    normalizeGitHubSlugFromUrl("git@github.com:TooLife/code-workspace.git"),
    "toolife/code-workspace",
  );
  assert.equal(
    normalizeGitHubSlugFromUrl("https://github.com/TooLife/code-workspace.git"),
    "toolife/code-workspace",
  );

  const fixture = createBareAndCloneFixture();
  try {
    git(fixture.work, ["remote", "add", "github", "https://github.com/TooLife/code-workspace.git"]);
    const clean = await runUpdatePreflight({
      repoRoot: fixture.work,
      repoSlug: "TooLife/code-workspace",
      env: { CWM_SUPERVISED: "1" },
      platform: "darwin",
    });
    assert.equal(clean.canAutoUpdate, true);
    assert.equal(clean.gitRemote, "github");
    assert.equal(clean.restartMode, "launcher");

    fs.writeFileSync(path.join(fixture.work, "package.json"), '{"version":"0.1.0","dirty":true}');
    const dirty = await runUpdatePreflight({
      repoRoot: fixture.work,
      repoSlug: "TooLife/code-workspace",
      env: { CWM_SUPERVISED: "1" },
      platform: "darwin",
    });
    assert.equal(dirty.canAutoUpdate, false);
    assert.ok(dirty.blockers.some((item) => item.code === "DIRTY_WORKTREE"));
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("Git 原地更新流水线：先构建再迁移；构建失败与迁移失败均自动回滚至原 commit", async () => {
  const fixture = createBareAndCloneFixture();
  try {
    const initialHead = git(fixture.work, ["rev-parse", "HEAD"]);
    const fetched = await fetchAndInspectTag({
      repoRoot: fixture.work,
      fetchTarget: fixture.bare,
      targetTag: "v0.2.0",
      currentBranch: "main",
    });
    assert.equal(fetched.branchDiverged, false);
    assert.equal(fetched.diff.backendChanged, true);
    assert.equal(fetched.diff.migrations.length, 1);
    assert.equal(fetched.diff.migrations[0].revision, "0016");

    // 1. 注入前端构建失败 → 必须自动回滚且绝不触发后端迁移
    let backendSyncedOnBuildFail = false;
    const buildFailed = await executeUpdatePipeline({
      repoRoot: fixture.work,
      home: path.join(fixture.root, "home"),
      apiOrigin: "http://127.0.0.1:8000",
      targetTag: "v0.2.0",
      targetVersion: "0.2.0",
      fromVersion: "0.1.0",
      previousHead: initialHead,
      previousBranch: "main",
      diff: fetched.diff,
      branchDiverged: false,
      syncBackend: true,
      backendMode: "local_source",
      backendPid: null,
      backendStartedAt: null,
      runCommand: async (_cmd, args) => {
        if (args.includes("build")) throw new Error("mock vite build error");
        return "ok";
      },
      backendSyncOverride: async () => {
        backendSyncedOnBuildFail = true;
        return { appliedMigrations: ["0016"] };
      },
    });
    assert.equal(buildFailed.ok, false);
    assert.equal(buildFailed.rolledBack, true);
    assert.equal(backendSyncedOnBuildFail, false);
    assert.equal(git(fixture.work, ["rev-parse", "HEAD"]), initialHead);

    // 2. 注入迁移失败 → 必须回滚 Git HEAD 至原 commit
    const migrationFailed = await executeUpdatePipeline({
      repoRoot: fixture.work,
      home: path.join(fixture.root, "home"),
      apiOrigin: "http://127.0.0.1:8000",
      targetTag: "v0.2.0",
      targetVersion: "0.2.0",
      fromVersion: "0.1.0",
      previousHead: initialHead,
      previousBranch: "main",
      diff: fetched.diff,
      branchDiverged: false,
      syncBackend: true,
      backendMode: "local_source",
      backendPid: null,
      backendStartedAt: null,
      runCommand: async () => "ok",
      backendSyncOverride: async () => {
        throw new Error("alembic upgrade failed");
      },
    });
    assert.equal(migrationFailed.ok, false);
    assert.equal(migrationFailed.rolledBack, true);
    assert.equal(git(fixture.work, ["rev-parse", "HEAD"]), initialHead);

    // 3. 完整成功路径：校验构建先于后端迁移，且最终切至 v0.2.0
    const order = [];
    const succeeded = await executeUpdatePipeline({
      repoRoot: fixture.work,
      home: path.join(fixture.root, "home"),
      apiOrigin: "http://127.0.0.1:8000",
      targetTag: "v0.2.0",
      targetVersion: "0.2.0",
      fromVersion: "0.1.0",
      previousHead: initialHead,
      previousBranch: "main",
      diff: fetched.diff,
      branchDiverged: false,
      syncBackend: true,
      backendMode: "local_source",
      backendPid: null,
      backendStartedAt: null,
      runCommand: async (_cmd, args) => {
        order.push(args.join(" "));
        return "ok";
      },
      backendSyncOverride: async () => {
        order.push("backend_sync");
        return { appliedMigrations: ["0016"], backupPath: "/tmp/mock.sql" };
      },
    });
    assert.equal(succeeded.ok, true);
    assert.deepEqual(succeeded.appliedMigrations, ["0016"]);
    assert.equal(order[order.length - 1], "backend_sync");
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(fixture.work, "package.json"), "utf8")).version,
      "0.2.0",
    );
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("后端拓扑探测精准区分 local_source、docker_local 与 remote，并识别 pending_migration", async () => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-topo-"));
  try {
    const localSrc = await probeBackendTopology({
      apiOrigin: "http://127.0.0.1:8000",
      clientRepoRoot: repoDir,
      clientVersion: "0.1.93",
      isPidAlive: () => true,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            version: "0.1.93",
            commit: "abc1234",
            runtime_mode: "source",
            repo_root: repoDir,
            pid: 99999,
            started_at: "2026-12-23T00:00:00Z",
            alembic_current: "0015",
            alembic_head: "0015",
            schema_status: "up_to_date",
          }),
          { status: 200 },
        ),
    });
    assert.equal(localSrc.mode, "local_source");
    assert.equal(localSrc.willSyncBackend, true);

    const localHostBare = os
      .hostname()
      .trim()
      .replace(/\.local$/i, "");
    if (localHostBare) {
      const mdnsLocalSrc = await probeBackendTopology({
        apiOrigin: `http://${localHostBare}.local:8000`,
        clientRepoRoot: repoDir,
        clientVersion: "0.1.93",
        isPidAlive: () => true,
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              version: "0.1.93",
              commit: "abc1234",
              runtime_mode: "source",
              repo_root: repoDir,
              pid: 99999,
              started_at: "2026-12-23T00:00:00Z",
              alembic_current: "0015",
              alembic_head: "0015",
              schema_status: "up_to_date",
            }),
            { status: 200 },
          ),
      });
      assert.equal(mdnsLocalSrc.mode, "local_source");
      assert.equal(mdnsLocalSrc.willSyncBackend, true);
    }

    const dockerLocal = await probeBackendTopology({
      apiOrigin: "http://127.0.0.1:8000",
      clientRepoRoot: repoDir,
      clientVersion: "0.2.0",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            version: "0.1.93",
            commit: "abc1234",
            runtime_mode: "docker",
            repo_root: "",
            pid: null,
            started_at: "2026-12-23T00:00:00Z",
            alembic_current: "0014",
            alembic_head: "0015",
            schema_status: "pending_migration",
          }),
          { status: 200 },
        ),
    });
    assert.equal(dockerLocal.mode, "docker_local");
    assert.equal(dockerLocal.willSyncBackend, false);
    assert.equal(dockerLocal.versionMismatch, true);
    assert.equal(dockerLocal.schemaStatus, "pending_migration");

    const remote = await probeBackendTopology({
      apiOrigin: "http://192.168.1.50:8000",
      clientRepoRoot: repoDir,
      clientVersion: "0.1.93",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            version: "0.1.93",
            runtime_mode: "source",
            repo_root: repoDir,
            pid: 123,
            schema_status: "up_to_date",
          }),
          { status: 200 },
        ),
    });
    assert.equal(remote.mode, "remote");
    assert.equal(remote.willSyncBackend, false);

    const npmSpec = resolveNpmInvocation(["run", "build"], "win32", {}, "C:\\node\\node.exe");
    assert.ok(npmSpec.command);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});
