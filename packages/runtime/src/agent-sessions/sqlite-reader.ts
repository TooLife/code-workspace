import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";

/** Read-only adapter: the assistant never migrates or writes another application's database. */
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
