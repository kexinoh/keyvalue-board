import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

function toPlain(row) {
  return row ? { ...row } : null;
}

export function openSqliteAdapter(dbPath, schemaPath) {
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  }

  const sqlite = new DatabaseSync(dbPath);
  sqlite.exec("PRAGMA journal_mode = WAL;");
  sqlite.exec("PRAGMA busy_timeout = 5000;");
  sqlite.exec("PRAGMA synchronous = NORMAL;");

  const schemaSql = fs.readFileSync(schemaPath, "utf-8");
  sqlite.exec(schemaSql);

  return {
    async first(sql, params = []) {
      const row = sqlite.prepare(sql).get(...params);
      return toPlain(row);
    },
    async all(sql, params = []) {
      const rows = sqlite.prepare(sql).all(...params);
      return rows.map((r) => ({ ...r }));
    },
    async run(sql, params = []) {
      return sqlite.prepare(sql).run(...params);
    },
    async batch(stmts) {
      sqlite.exec("BEGIN");
      try {
        const results = stmts.map((s) => {
          const rows = sqlite.prepare(s.sql).all(...(s.params ?? []));
          return rows.map((r) => ({ ...r }));
        });
        sqlite.exec("COMMIT");
        return results;
      } catch (err) {
        sqlite.exec("ROLLBACK");
        throw err;
      }
    },
    close() {
      sqlite.close();
    },
  };
}
