/**
 * Where the facilitator remembers which verdicts already settled, so a verdict
 * cannot pay twice (spec 6, `KYP_REPLAYED`). A verdict is identified by its id
 * together with the evaluator key that signed it.
 */
import { DatabaseSync } from "node:sqlite";

export interface SettledStore {
  has(id: string, evaluatorKey: string): boolean | Promise<boolean>;
  add(id: string, evaluatorKey: string): void | Promise<void>;
}

/** Keeps settled ids in memory. They are lost when the process stops. */
export function memoryStore(): SettledStore {
  const settled = new Set<string>();
  return {
    has: (id, key) => settled.has(`${key}:${id}`),
    add: (id, key) => void settled.add(`${key}:${id}`),
  };
}

/** Keeps settled ids in a SQLite file (`node:sqlite`, no native dependency). */
export function sqliteStore(path: string): SettledStore & { close(): void } {
  const db = new DatabaseSync(path);
  db.exec(
    `CREATE TABLE IF NOT EXISTS settled_verdicts (
       evaluator_key TEXT NOT NULL,
       verdict_id    TEXT NOT NULL,
       settled_at    TEXT NOT NULL,
       PRIMARY KEY (evaluator_key, verdict_id)
     )`,
  );
  const select = db.prepare("SELECT 1 FROM settled_verdicts WHERE evaluator_key = ? AND verdict_id = ?");
  const insert = db.prepare(
    "INSERT OR IGNORE INTO settled_verdicts (evaluator_key, verdict_id, settled_at) VALUES (?, ?, ?)",
  );
  return {
    has: (id, key) => select.get(key, id) !== undefined,
    add: (id, key) => void insert.run(key, id, new Date().toISOString()),
    close: () => db.close(),
  };
}
