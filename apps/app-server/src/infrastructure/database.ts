import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { renumber } from "../modules/releases/planning.ts";

const MIGRATIONS: Array<string | ((db: Database.Database) => void)> = [
  `
  CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    applied_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS repositories (
    id TEXT PRIMARY KEY,
    alias TEXT NOT NULL UNIQUE,
    canonical_path TEXT NOT NULL,
    subpath TEXT NOT NULL DEFAULT '',
    remote_url TEXT,
    source_hash TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS requirements (
    id TEXT PRIMARY KEY,
    key TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    content_md TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS workspaces (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL,
    workspace_file TEXT NOT NULL UNIQUE,
    description TEXT NOT NULL DEFAULT '',
    mtime REAL NOT NULL,
    requirement_id TEXT UNIQUE REFERENCES requirements(id) ON DELETE SET NULL,
    snapshot_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS requirement_repositories (
    requirement_id TEXT NOT NULL REFERENCES requirements(id) ON DELETE CASCADE,
    repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE RESTRICT,
    branch TEXT NOT NULL,
    from_ref TEXT NOT NULL DEFAULT '',
    mode TEXT NOT NULL CHECK(mode IN ('worktree', 'checkout')),
    subpath TEXT NOT NULL DEFAULT '',
    PRIMARY KEY(requirement_id, repository_id)
  );
  CREATE TABLE IF NOT EXISTS acceptance_items (
    id TEXT PRIMARY KEY,
    requirement_id TEXT NOT NULL REFERENCES requirements(id) ON DELETE CASCADE,
    content TEXT NOT NULL,
    checked_at TEXT,
    checked_by TEXT,
    sort_order INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS versions (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    notes_md TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS version_requirements (
    version_id TEXT NOT NULL REFERENCES versions(id) ON DELETE CASCADE,
    requirement_id TEXT NOT NULL REFERENCES requirements(id) ON DELETE CASCADE,
    sort_order INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(version_id, requirement_id)
  );
  CREATE TABLE IF NOT EXISTS audit_runs (
    id TEXT PRIMARY KEY,
    version_id TEXT NOT NULL REFERENCES versions(id) ON DELETE CASCADE,
    result TEXT NOT NULL,
    report_md TEXT NOT NULL,
    snapshot_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS audit_findings (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES audit_runs(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    severity TEXT NOT NULL,
    message TEXT NOT NULL,
    evidence_json TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    state TEXT NOT NULL,
    input_json TEXT NOT NULL,
    result_json TEXT,
    error TEXT,
    logs_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_workspaces_mtime ON workspaces(mtime DESC);
  `,
  `
  CREATE TABLE workspace_repositories (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE RESTRICT,
    mount_alias TEXT NOT NULL,
    folder_path TEXT NOT NULL,
    branch TEXT NOT NULL DEFAULT '',
    from_ref TEXT NOT NULL DEFAULT '',
    mode TEXT NOT NULL CHECK(mode IN ('worktree', 'checkout')),
    path_exists INTEGER NOT NULL DEFAULT 0,
    sort_order INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(workspace_id, sort_order)
  );
  CREATE INDEX idx_workspace_repositories_repository ON workspace_repositories(repository_id, workspace_id);
  CREATE VIEW effective_requirement_repositories AS
    SELECT w.requirement_id, wr.repository_id, wr.branch, wr.from_ref, wr.mode, wr.folder_path
    FROM workspaces w JOIN workspace_repositories wr ON wr.workspace_id = w.id
    WHERE w.requirement_id IS NOT NULL
    UNION ALL
    SELECT rr.requirement_id, rr.repository_id, rr.branch, rr.from_ref, rr.mode, r.canonical_path
    FROM requirement_repositories rr JOIN repositories r ON r.id = rr.repository_id
    WHERE NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.requirement_id = rr.requirement_id);
  `,
  `ALTER TABLE workspaces ADD COLUMN kind TEXT NOT NULL DEFAULT 'local' CHECK(kind IN ('local', 'virtual'));`,
  `ALTER TABLE versions ADD COLUMN release_date TEXT;`,
  `ALTER TABLE versions ADD COLUMN archived_at TEXT;
    CREATE VIEW archived_requirements AS
      SELECT r.id, MAX(v.archived_at) AS archived_at FROM requirements r
      JOIN version_requirements vr ON vr.requirement_id = r.id JOIN versions v ON v.id = vr.version_id
      GROUP BY r.id HAVING COUNT(*) = COUNT(v.archived_at);
    CREATE VIEW archived_workspaces AS
      SELECT w.id, ar.archived_at FROM workspaces w JOIN archived_requirements ar ON ar.id = w.requirement_id;
    CREATE INDEX idx_versions_archived ON versions(archived_at);`,
  `CREATE UNIQUE INDEX idx_requirement_single_version ON version_requirements(requirement_id);`,
  `ALTER TABLE repositories ADD COLUMN review_enabled INTEGER NOT NULL DEFAULT 1 CHECK(review_enabled IN (0, 1));
   UPDATE repositories SET review_enabled=0 WHERE alias IN ('apps', 'terraform-request');`,
  `ALTER TABLE versions ADD COLUMN published_at TEXT;
   ALTER TABLE versions ADD COLUMN schedule_order INTEGER NOT NULL DEFAULT 0;
   CREATE TABLE release_numbering (id INTEGER PRIMARY KEY CHECK(id=1), baseline TEXT NOT NULL);
   INSERT INTO release_numbering VALUES (1, 'V1.9.12');`,
  dropRequirementWorkspaceUnique,
  `CREATE TABLE agent_session_statuses (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    tool TEXT NOT NULL CHECK(tool IN ('cursor', 'claude', 'codex', 'opencode')),
    session_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('unmarked', 'processing', 'completed')),
    updated_at TEXT NOT NULL,
    PRIMARY KEY(workspace_id, tool, session_id)
  );`,
  // Retire the earlier manual labels; Agent state is now read directly from each tool.
  `DROP TABLE IF EXISTS agent_session_statuses;`,
  // Retained for migration compatibility and historical records; web Codex control is retired.
  `CREATE TABLE workspace_codex_sessions (
    workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
    snapshot_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );`,
  `ALTER TABLE repositories ADD COLUMN commit_compare_branch TEXT NOT NULL DEFAULT 'production';`,
  `CREATE TABLE users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE login_sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL
  );
  CREATE TABLE invites (
    id TEXT PRIMARY KEY,
    code TEXT NOT NULL UNIQUE,
    created_by TEXT NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL,
    used_by TEXT REFERENCES users(id),
    used_at TEXT
  );
  CREATE TABLE user_settings (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (user_id, key)
  );
  ALTER TABLE workspaces ADD COLUMN created_by TEXT REFERENCES users(id);`,
  // Cancelling a requirement keeps every row and its Workspaces; the requirement just leaves
  // the working lists and becomes read-only, so the record can be restored later.
  `ALTER TABLE requirements ADD COLUMN cancelled_at TEXT;
    DROP VIEW IF EXISTS archived_workspaces;
    DROP VIEW IF EXISTS archived_requirements;
    CREATE VIEW archived_requirements AS
      SELECT r.id,
        CASE WHEN r.cancelled_at IS NOT NULL THEN r.cancelled_at ELSE MAX(v.archived_at) END AS archived_at
      FROM requirements r
      LEFT JOIN version_requirements vr ON vr.requirement_id = r.id
      LEFT JOIN versions v ON v.id = vr.version_id
      GROUP BY r.id
      HAVING r.cancelled_at IS NOT NULL
        OR (COUNT(vr.version_id) > 0 AND COUNT(vr.version_id) = COUNT(v.archived_at));
    CREATE VIEW archived_workspaces AS
      SELECT w.id, ar.archived_at FROM workspaces w JOIN archived_requirements ar ON ar.id = w.requirement_id;`,
  // The push plan is drafted per version; a column per section keeps the handover text and the
  // fields the user edited separate, so regenerating with AI never overwrites a hand-written one.
  `CREATE TABLE push_plans (
    version_id TEXT PRIMARY KEY REFERENCES versions(id) ON DELETE CASCADE,
    project_name TEXT NOT NULL DEFAULT '',
    version_type TEXT NOT NULL DEFAULT '',
    wiki TEXT NOT NULL DEFAULT '',
    scripts TEXT NOT NULL DEFAULT '',
    configs TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
  );`,
  // 自动 AI 仓库摘要：开关与最近一次本机扫描写回的结果（实体边界 / 技术栈 / 整体摘要）。
  `ALTER TABLE repositories ADD COLUMN ai_summary_enabled INTEGER NOT NULL DEFAULT 0 CHECK(ai_summary_enabled IN (0, 1));
   ALTER TABLE repositories ADD COLUMN ai_summary_json TEXT;
   ALTER TABLE repositories ADD COLUMN ai_summary_head TEXT;
   ALTER TABLE repositories ADD COLUMN ai_summary_updated_at TEXT;
   ALTER TABLE repositories ADD COLUMN ai_summary_error TEXT;`,
  // 未关联需求的 Workspace 单独归档，不跟着版本或需求走。
  `ALTER TABLE workspaces ADD COLUMN archived_at TEXT;
    DROP VIEW IF EXISTS archived_workspaces;
    CREATE VIEW archived_workspaces AS
      SELECT w.id, ar.archived_at AS archived_at
      FROM workspaces w
      JOIN archived_requirements ar ON ar.id = w.requirement_id
      UNION ALL
      SELECT w.id, w.archived_at AS archived_at
      FROM workspaces w
      WHERE w.requirement_id IS NULL AND w.archived_at IS NOT NULL;`,
];

function dropRequirementWorkspaceUnique(db: Database.Database) {
  db.exec(`
    DROP VIEW IF EXISTS archived_workspaces;
    DROP VIEW IF EXISTS effective_requirement_repositories;
    CREATE TABLE workspaces_next (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL,
      workspace_file TEXT NOT NULL UNIQUE,
      description TEXT NOT NULL DEFAULT '',
      mtime REAL NOT NULL,
      requirement_id TEXT REFERENCES requirements(id) ON DELETE SET NULL,
      snapshot_json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'local' CHECK(kind IN ('local', 'virtual'))
    );
    INSERT INTO workspaces_next(id, slug, workspace_file, description, mtime, requirement_id, snapshot_json, updated_at, kind)
      SELECT id, slug, workspace_file, description, mtime, requirement_id, snapshot_json, updated_at, kind FROM workspaces;
    DROP TABLE workspaces;
    ALTER TABLE workspaces_next RENAME TO workspaces;
    CREATE INDEX idx_workspaces_mtime ON workspaces(mtime DESC);
    CREATE INDEX idx_workspaces_requirement ON workspaces(requirement_id);
    CREATE VIEW effective_requirement_repositories AS
      SELECT w.requirement_id, wr.repository_id, wr.branch, wr.from_ref, wr.mode, wr.folder_path
      FROM workspaces w JOIN workspace_repositories wr ON wr.workspace_id = w.id
      WHERE w.requirement_id IS NOT NULL
      UNION ALL
      SELECT rr.requirement_id, rr.repository_id, rr.branch, rr.from_ref, rr.mode, r.canonical_path
      FROM requirement_repositories rr JOIN repositories r ON r.id = rr.repository_id
      WHERE NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.requirement_id = rr.requirement_id);
    CREATE VIEW archived_workspaces AS
      SELECT w.id, ar.archived_at FROM workspaces w JOIN archived_requirements ar ON ar.id = w.requirement_id;
  `);
}

export type WorkbenchDatabase = Database.Database;

export function openDatabase(dataDirectory: string): WorkbenchDatabase {
  fs.mkdirSync(dataDirectory, { recursive: true });
  const db = new Database(path.join(dataDirectory, "workbench.sqlite"));
  try {
    fs.chmodSync(db.name, 0o600);
  } catch {
    /* Windows uses directory ACLs. */
  }
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    applied_at TEXT NOT NULL
  )`);
  const currentVersion = (
    db.prepare("SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations").get() as {
      version: number;
    }
  ).version;
  if (currentVersion > 0 && currentVersion < MIGRATIONS.length) {
    const backupDirectory = path.join(dataDirectory, "backups");
    fs.mkdirSync(backupDirectory, { recursive: true });
    db.prepare("VACUUM INTO ?").run(
      path.join(backupDirectory, "before-migration-" + Date.now() + ".sqlite"),
    );
  }
  MIGRATIONS.forEach((migration, index) => {
    const version = index + 1;
    const exists = db.prepare("SELECT 1 FROM schema_migrations WHERE version = ?").get(version);
    if (exists) return;
    const apply = () => {
      if (typeof migration === "function") migration(db);
      else db.exec(migration);
      const issues = db.pragma("foreign_key_check");
      if (Array.isArray(issues) && issues.length) throw new Error("迁移后外键检查失败");
      db.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)").run(
        version,
        new Date().toISOString(),
      );
    };
    if (typeof migration === "function") {
      db.pragma("foreign_keys = OFF");
      try {
        db.transaction(apply)();
      } finally {
        db.pragma("foreign_keys = ON");
      }
    } else db.transaction(apply)();
  });
  db.prepare(
    "UPDATE jobs SET state = 'interrupted', finished_at = ? WHERE state IN ('pending', 'running')",
  ).run(new Date().toISOString());
  db.transaction(() => renumber(db))();
  return db;
}

/** Only the dated daily snapshots rotate. Pre-change safety copies (`before-migration-*`,
 * `before-upgrade-*`, `manual-*`) are the backups an upgrade depends on, and sorting by name
 * put them ahead of the daily ones, so they were deleted first. */
const DAILY_BACKUP = /^workbench-\d{4}-\d{2}-\d{2}\.sqlite$/;

export async function backupDatabase(db: WorkbenchDatabase, dataDirectory: string): Promise<void> {
  const backupDirectory = path.join(dataDirectory, "backups");
  fs.mkdirSync(backupDirectory, { recursive: true });
  const stamp = new Date().toISOString().slice(0, 10);
  const destination = path.join(backupDirectory, `workbench-${stamp}.sqlite`);
  if (!fs.existsSync(destination)) await db.backup(destination);
  const backups = fs
    .readdirSync(backupDirectory)
    .filter((name) => DAILY_BACKUP.test(name))
    .sort()
    .reverse();
  backups.slice(7).forEach((name) => fs.rmSync(path.join(backupDirectory, name), { force: true }));
}
