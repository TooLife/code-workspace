import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";

/**
 * 只读打开 Cursor 或 OpenCode 的 SQLite。助手不迁移、不写入其它应用的数据库，
 * 打不开或结构对不上时由调用方当成没有会话。
 */
export class SqliteReader {
  private database: DatabaseSync;

  constructor(file: string, _options?: { readonly: boolean; fileMustExist: boolean }) {
    if (!fs.existsSync(file)) throw new Error("会话数据库不存在");
    this.database = new DatabaseSync(file, { readOnly: true });
  }

  prepare(sql: string) {
    return this.database.prepare(sql);
  }

  close() {
    this.database.close();
  }
}
