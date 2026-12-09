import { Database } from "bun:sqlite";

const db = new Database("sleep.db");
db.exec("PRAGMA journal_mode = WAL;");

db.exec(`
  CREATE TABLE IF NOT EXISTS entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    started_at TEXT NOT NULL,
    ended_at TEXT,
    note TEXT NOT NULL DEFAULT ''
  );
`);

export type Entry = {
  id: number;
  started_at: string; // ISO UTC
  ended_at: string | null; // ISO UTC, null = идёт сон
  note: string;
};

export type Feeding = {
  id: number;
  at: string; // ISO UTC — время окончания кормления
  amount_ml: number;
};

db.exec(`
  CREATE TABLE IF NOT EXISTS feedings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    amount_ml INTEGER NOT NULL DEFAULT 60
  );
`);

export type Poop = {
  id: number;
  at: string; // ISO UTC — время события
  note: string;
};

db.exec(`
  CREATE TABLE IF NOT EXISTS poops (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT ''
  );
`);

export const getActive = (): Entry | undefined =>
  db
    .query<Entry, []>("SELECT * FROM entries WHERE ended_at IS NULL ORDER BY id DESC LIMIT 1")
    .get() ?? undefined;

// Без лимита: журнал и обзоры должны показывать всю историю, а не последние 200
export const listEntries = (): Entry[] =>
  db.query<Entry, []>("SELECT * FROM entries ORDER BY started_at DESC").all();

// Выборка за диапазон дат (границы — ISO-строки, сравнение лексикографическое)
export const listEntriesRange = (fromIso: string, toIso: string): Entry[] =>
  db
    .query<Entry, [string, string]>(
      "SELECT * FROM entries WHERE started_at >= ? AND started_at <= ? ORDER BY started_at ASC"
    )
    .all(fromIso, toIso);

export const getEntry = (id: number): Entry | undefined =>
  db.query<Entry, [number]>("SELECT * FROM entries WHERE id = ?").get(id) ?? undefined;

export const createEntry = (
  startedAt: string,
  endedAt: string | null,
  note = ""
): Entry =>
  db
    .query<Entry, [string, string | null, string]>(
      "INSERT INTO entries (started_at, ended_at, note) VALUES (?, ?, ?) RETURNING *"
    )
    .get(startedAt, endedAt, note)!;

// Атомарный старт: вставка происходит только если активного сна нет.
// SQLite сериализует записи (WAL, один пишущий), поэтому WHERE NOT EXISTS
// внутри одного INSERT не даёт двум параллельным клиентам открыть два сна.
export const startSleep = (startedAt: string, note = ""): Entry | undefined =>
  db
    .query<Entry, [string, string | null, string]>(
      `INSERT INTO entries (started_at, ended_at, note)
       SELECT ?, ?, ?
       WHERE NOT EXISTS (SELECT 1 FROM entries WHERE ended_at IS NULL)
       RETURNING *`
    )
    .get(startedAt, null, note) ?? undefined;

// Атомарный стоп: завершаем единственный активный сон (ended_at IS NULL).
export const stopSleep = (endedAt: string): Entry | undefined =>
  db
    .query<Entry, [string]>(
      "UPDATE entries SET ended_at = ? WHERE ended_at IS NULL RETURNING *"
    )
    .get(endedAt) ?? undefined;

export const updateEntry = (
  id: number,
  startedAt: string,
  endedAt: string | null,
  note: string
): Entry | undefined =>
  db
    .query<Entry, [string, string | null, string, number]>(
      "UPDATE entries SET started_at = ?, ended_at = ?, note = ? WHERE id = ? RETURNING *"
    )
    .get(startedAt, endedAt, note, id) ?? undefined;

export const deleteEntry = (id: number): boolean =>
  db.query("DELETE FROM entries WHERE id = ?").run(id).changes > 0;

// ---------- Питание ----------
export const listFeedings = (): Feeding[] =>
  db.query<Feeding, []>("SELECT * FROM feedings ORDER BY at DESC").all();

export const getFeeding = (id: number): Feeding | undefined =>
  db.query<Feeding, [number]>("SELECT * FROM feedings WHERE id = ?").get(id) ?? undefined;

export const listFeedingsRange = (fromIso: string, toIso: string): Feeding[] =>
  db
    .query<Feeding, [string, string]>(
      "SELECT * FROM feedings WHERE at >= ? AND at <= ? ORDER BY at ASC"
    )
    .all(fromIso, toIso);

export const createFeeding = (at: string, amountMl: number): Feeding =>
  db
    .query<Feeding, [string, number]>(
      "INSERT INTO feedings (at, amount_ml) VALUES (?, ?) RETURNING *"
    )
    .get(at, amountMl)!;

export const updateFeeding = (id: number, at: string, amountMl: number): Feeding | undefined =>
  db
    .query<Feeding, [string, number, number]>(
      "UPDATE feedings SET at = ?, amount_ml = ? WHERE id = ? RETURNING *"
    )
    .get(at, amountMl, id) ?? undefined;

export const deleteFeeding = (id: number): boolean =>
  db.query("DELETE FROM feedings WHERE id = ?").run(id).changes > 0;

// ---------- Покаканья ----------
export const listPoops = (): Poop[] =>
  db.query<Poop, []>("SELECT * FROM poops ORDER BY at DESC").all();

export const getPoop = (id: number): Poop | undefined =>
  db.query<Poop, [number]>("SELECT * FROM poops WHERE id = ?").get(id) ?? undefined;

// Выборка за диапазон дат (границы — ISO-строки, сравнение лексикографическое)
export const listPoopsRange = (fromIso: string, toIso: string): Poop[] =>
  db
    .query<Poop, [string, string]>(
      "SELECT * FROM poops WHERE at >= ? AND at <= ? ORDER BY at ASC"
    )
    .all(fromIso, toIso);

export const createPoop = (at: string, note = ""): Poop =>
  db
    .query<Poop, [string, string]>(
      "INSERT INTO poops (at, note) VALUES (?, ?) RETURNING *"
    )
    .get(at, note)!;

export const updatePoop = (id: number, at: string, note: string): Poop | undefined =>
  db
    .query<Poop, [string, string, number]>(
      "UPDATE poops SET at = ?, note = ? WHERE id = ? RETURNING *"
    )
    .get(at, note, id) ?? undefined;

export const deletePoop = (id: number): boolean =>
  db.query("DELETE FROM poops WHERE id = ?").run(id).changes > 0;

export default db;
