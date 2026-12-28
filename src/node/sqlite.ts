import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";

import type { CfSqlCursor, CfSqlStorage, SqlValue } from "../cf/cf-types.ts";

export const DEFAULT_SQLITE_PATH = "./data/t3-wake.sqlite";

function binding(value: SqlValue): SQLInputValue {
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return value;
}

function hasStatement(sql: string): boolean {
  return sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, "").replace(/[;\s]/g, "").length > 0;
}

/** `CfSqlStorage` on a local SQLite file through Node's built-in `node:sqlite`. */
export class NodeSqliteStorage implements CfSqlStorage {
  private readonly db: DatabaseSync;
  private readonly stats: StatementSync;
  private closed = false;

  constructor(path: string = DEFAULT_SQLITE_PATH) {
    const memory = path === ":memory:";
    if (!memory) mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    try {
      this.db.exec("PRAGMA busy_timeout = 5000");
      this.db.exec("PRAGMA journal_mode = WAL");
      this.db.exec("PRAGMA synchronous = NORMAL");
      this.db.exec("PRAGMA foreign_keys = ON");
      if (!memory) {
        for (const suffix of ["", "-wal", "-shm"]) {
          try {
            chmodSync(`${path}${suffix}`, 0o600);
          } catch {
            // WAL sidecars appear on the first write and inherit the database mode.
          }
        }
      }
      this.stats = this.db.prepare("SELECT total_changes() AS total, changes() AS changes, last_insert_rowid() AS rowid");
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  exec(query: string, ...bindings: SqlValue[]): CfSqlCursor {
    const args = bindings.map(binding);
    let statement = this.db.prepare(query);
    let rest = query.slice(statement.sourceSQL.length);
    if (args.length > 0 && hasStatement(rest)) throw new Error("bindings cannot be used with multiple SQL statements");
    while (hasStatement(rest)) {
      statement.run();
      const next = rest;
      statement = this.db.prepare(next);
      rest = next.slice(statement.sourceSQL.length);
    }
    const before = Number(this.stats.get()?.total ?? 0);
    const rows = statement.all(...args).map((row) => ({ ...row }));
    const after = this.stats.get() ?? {};
    const wrote = Number(after.total ?? 0) !== before;
    const changes = wrote ? Number(after.changes ?? 0) : 0;
    return {
      toArray: () => rows,
      changes,
      rowsWritten: changes,
      lastInsertRowid: wrote ? (after.rowid as number | bigint) : 0,
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
