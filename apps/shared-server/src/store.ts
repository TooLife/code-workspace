import type { WorkbenchDatabase } from '../../local-server/src/database.ts';
import { createHash, randomBytes, scrypt as derive, timingSafeEqual } from 'node:crypto';
const scrypt = (value:string,salt:string) => new Promise<Buffer>((resolve,reject)=>derive(value,salt,64,{N:131072,r:8,p:1,maxmem:256*1024*1024},(error,key)=>error?reject(error):resolve(key)));
export const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export const token = () => randomBytes(32).toString('base64url');
export async function passwordHash(value: string): Promise<string> {
  const salt = randomBytes(16).toString('hex');
  const key = await scrypt(value, salt);
  return salt + ':' + key.toString('hex');
}
export async function passwordMatches(value: string, stored: string) {
  const [salt, hex] = stored.split(':');
  const key = await scrypt(value, salt);
  const expected = Buffer.from(hex || '', 'hex');
  return expected.length === key.length && timingSafeEqual(key, expected);
}
export function initializeSharedStore(db: WorkbenchDatabase) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS shared_users(id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('admin','member')), created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS shared_sessions(id TEXT PRIMARY KEY, data TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS shared_invites(hash TEXT PRIMARY KEY, expires INTEGER NOT NULL, used_at TEXT);
    CREATE TABLE IF NOT EXISTS shared_devices(id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES shared_users(id), name TEXT NOT NULL, platform TEXT NOT NULL, token_hash TEXT UNIQUE NOT NULL, revoked_at TEXT);
    CREATE TABLE IF NOT EXISTS shared_pairings(hash TEXT PRIMARY KEY, expires INTEGER NOT NULL, device_id TEXT NOT NULL, name TEXT NOT NULL, platform TEXT NOT NULL, claim_hash TEXT NOT NULL, owner_id TEXT REFERENCES shared_users(id));
    CREATE TABLE IF NOT EXISTS shared_bindings(device_id TEXT NOT NULL REFERENCES shared_devices(id), workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, state TEXT NOT NULL, PRIMARY KEY(device_id,workspace_id));
    CREATE TABLE IF NOT EXISTS shared_device_jobs(id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES shared_users(id), device_id TEXT NOT NULL REFERENCES shared_devices(id), local_id TEXT NOT NULL, version_id TEXT NOT NULL REFERENCES versions(id) ON DELETE CASCADE, created_at TEXT NOT NULL, public_input_json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS shared_imports(source_id TEXT PRIMARY KEY, imported_at TEXT NOT NULL);
    DROP TABLE IF EXISTS shared_directory_settings;
  `);
}
// @fastify/session owns signed cookies; only their hashes and server-side sessions are persisted.
export class SqliteSessionStore {
  constructor(private db: WorkbenchDatabase) {}
  set(id: string, session: any, callback: (error?: Error) => void) {
    try {
      this.db.prepare('DELETE FROM shared_sessions WHERE expires<?').run(Date.now());
      this.db.prepare('INSERT OR REPLACE INTO shared_sessions VALUES(?,?,?)').run(digest(id), JSON.stringify(session), Date.now() + 7 * 86400000); callback();
    } catch (error) { callback(error as Error); }
  }
  get(id: string, callback: (error: Error | null, value?: any) => void) {
    try { const row = this.db.prepare('SELECT data FROM shared_sessions WHERE id=? AND expires>?').get(digest(id), Date.now()) as {data:string}|undefined; callback(null, row ? JSON.parse(row.data) : undefined); }
    catch (error) { callback(error as Error); }
  }
  destroy(id: string, callback: (error?: Error) => void) { try { this.db.prepare('DELETE FROM shared_sessions WHERE id=?').run(digest(id)); callback(); } catch(error) {callback(error as Error);} }
}
