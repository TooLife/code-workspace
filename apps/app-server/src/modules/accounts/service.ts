import { type WorkbenchSettings } from "@code-workspace/runtime";
import { randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import type { WorkbenchDatabase } from "../../infrastructure/database.ts";

const SESSION_MS = 7 * 24 * 60 * 60 * 1000;
type ToolName = keyof WorkbenchSettings["tools"];
type StoredTools = { platform: string; edited: ToolName[]; commands: WorkbenchSettings["tools"] };
const TOOL_NAMES: ToolName[] = [
  "vscode",
  "cursor",
  "idea",
  "claude",
  "codex",
  "cursorCli",
  "opencode",
];

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 32);
  return "scrypt:" + salt.toString("hex") + ":" + hash.toString("hex");
}

export function verifyPassword(password: string, stored: string): boolean {
  const [kind, saltHex, hashHex] = stored.split(":");
  if (kind !== "scrypt" || !saltHex || !hashHex) return false;
  const actual = scryptSync(password, Buffer.from(saltHex, "hex"), 32);
  const expected = Buffer.from(hashHex, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function userCount(db: WorkbenchDatabase): number {
  return (db.prepare("SELECT COUNT(*) AS count FROM users").get() as { count: number }).count;
}

export function findUser(db: WorkbenchDatabase, username: string) {
  return db
    .prepare("SELECT id, username, password_hash FROM users WHERE username = ?")
    .get(username) as { id: string; username: string; password_hash: string } | undefined;
}

export function createUser(
  db: WorkbenchDatabase,
  username: string,
  password: string,
): { id: string; username: string } {
  const id = randomUUID();
  db.prepare("INSERT INTO users(id, username, password_hash, created_at) VALUES (?, ?, ?, ?)").run(
    id,
    username,
    hashPassword(password),
    new Date().toISOString(),
  );
  return { id, username };
}

export function createLogin(db: WorkbenchDatabase, userId: string): string {
  const id = randomBytes(24).toString("hex");
  const expires = new Date(Date.now() + SESSION_MS).toISOString();
  db.prepare("INSERT INTO login_sessions(id, user_id, expires_at) VALUES (?, ?, ?)").run(
    id,
    userId,
    expires,
  );
  return id;
}

export function readLogin(
  db: WorkbenchDatabase,
  sessionId: string | undefined,
): { userId: string; username: string } | undefined {
  if (!sessionId) return undefined;
  const row = db
    .prepare(
      "SELECT s.user_id AS userId, u.username AS username, s.expires_at AS expiresAt FROM login_sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ?",
    )
    .get(sessionId) as { userId: string; username: string; expiresAt: string } | undefined;
  if (!row) return undefined;
  if (row.expiresAt < new Date().toISOString()) {
    db.prepare("DELETE FROM login_sessions WHERE id = ?").run(sessionId);
    return undefined;
  }
  return { userId: row.userId, username: row.username };
}

export function deleteLogin(db: WorkbenchDatabase, sessionId: string | undefined): void {
  if (sessionId) db.prepare("DELETE FROM login_sessions WHERE id = ?").run(sessionId);
}

export function inviteCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = randomBytes(8);
  return [...bytes].map((value) => alphabet[value % alphabet.length]).join("");
}

export function createInvite(db: WorkbenchDatabase, userId: string) {
  const id = randomUUID();
  const code = inviteCode();
  const createdAt = new Date().toISOString();
  db.prepare("INSERT INTO invites(id, code, created_by, created_at) VALUES (?, ?, ?, ?)").run(
    id,
    code,
    userId,
    createdAt,
  );
  return { id, code, createdAt, usedAt: null as string | null, usedBy: null as string | null };
}

export function listInvites(db: WorkbenchDatabase) {
  return db
    .prepare(
      "SELECT i.code, i.created_at AS createdAt, i.used_at AS usedAt, creator.username AS createdBy, used.username AS usedBy FROM invites i JOIN users creator ON creator.id = i.created_by LEFT JOIN users used ON used.id = i.used_by ORDER BY i.created_at DESC",
    )
    .all();
}

export function takeInvite(db: WorkbenchDatabase, code: string, userId: string): boolean {
  const result = db
    .prepare("UPDATE invites SET used_by = ?, used_at = ? WHERE code = ? AND used_at IS NULL")
    .run(userId, new Date().toISOString(), code.trim());
  return result.changes === 1;
}

export function readUserSetting<T>(
  db: WorkbenchDatabase,
  userId: string,
  key: string,
): T | undefined {
  const row = db
    .prepare("SELECT value_json FROM user_settings WHERE user_id = ? AND key = ?")
    .get(userId, key) as { value_json: string } | undefined;
  return row ? (JSON.parse(row.value_json) as T) : undefined;
}

export function writeUserSetting(
  db: WorkbenchDatabase,
  userId: string,
  key: string,
  value: unknown,
): void {
  db.prepare(
    "INSERT INTO user_settings(user_id, key, value_json, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(user_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
  ).run(userId, key, JSON.stringify(value), new Date().toISOString());
}

export function userParent(db: WorkbenchDatabase, userId: string): string {
  return readUserSetting<string>(db, userId, "parentFolder") || "";
}

export function viewerParent(
  db: WorkbenchDatabase,
  userId: string | undefined,
  serverParent: string,
): string {
  if (!userId) return serverParent;
  return userParent(db, userId);
}

export function userSources(db: WorkbenchDatabase, userId: string): string[] {
  return readUserSetting<string[]>(db, userId, "workspaceSources") || [];
}

const EMPTY_TOOLS: WorkbenchSettings["tools"] = {
  vscode: "",
  cursor: "",
  idea: "",
  claude: "",
  codex: "",
  cursorCli: "",
  opencode: "",
};

export function userTools(db: WorkbenchDatabase, userId: string): WorkbenchSettings["tools"] {
  const stored = readUserSetting<StoredTools>(db, userId, "tools");
  return { ...EMPTY_TOOLS, ...(stored?.commands || {}) };
}

export function saveUserTools(
  db: WorkbenchDatabase,
  userId: string,
  patch: Partial<WorkbenchSettings["tools"]>,
): WorkbenchSettings["tools"] {
  const current = userTools(db, userId);
  const stored = readUserSetting<StoredTools>(db, userId, "tools");
  const edited = new Set(stored?.edited || []);
  const commands = { ...current };
  for (const name of TOOL_NAMES) {
    if (patch[name] === undefined) continue;
    commands[name] = patch[name] || "";
    edited.add(name);
  }
  writeUserSetting(db, userId, "tools", {
    platform: process.platform,
    edited: [...edited],
    commands,
  });
  return commands;
}

export function creatorName(db: WorkbenchDatabase, userId: unknown): string | null {
  if (typeof userId !== "string" || !userId) return null;
  const row = db.prepare("SELECT username FROM users WHERE id = ?").get(userId) as
    { username: string } | undefined;
  return row?.username || null;
}

export function claimCreator(
  db: WorkbenchDatabase,
  workspaceId: string,
  userId: string | undefined,
): void {
  if (!userId) return;
  db.prepare("UPDATE workspaces SET created_by = ? WHERE id = ? AND created_by IS NULL").run(
    userId,
    workspaceId,
  );
}

export function validAccount(username: string, password: string): string | undefined {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{2,31}$/.test(username))
    return "用户名需为 3 到 32 位字母、数字、点、下划线或短横线";
  if (password.length < 8 || password.length > 128) return "密码至少 8 位";
}
