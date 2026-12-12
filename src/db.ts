import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

// ---------- общая схема для каждой базы пользователя ----------
const initSchema = (db: Database) => {
  db.exec("PRAGMA journal_mode = WAL;");

  db.exec(`
    CREATE TABLE IF NOT EXISTS entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      started_at TEXT NOT NULL,
      ended_at TEXT,
      note TEXT NOT NULL DEFAULT ''
    );
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS feedings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at TEXT NOT NULL,
      amount_ml INTEGER NOT NULL DEFAULT 60
    );
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS poops (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT ''
    );
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS predictions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at TEXT NOT NULL,
      data_hash TEXT NOT NULL,
      payload TEXT NOT NULL
    );
  `);

  // Профиль малыша (одна строка на базу пользователя)
  db.exec(`
    CREATE TABLE IF NOT EXISTS profile (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      birth_date TEXT,
      sex TEXT,
      notes TEXT NOT NULL DEFAULT ''
    );
  `);

  // Миграция: таблица profile могла быть создана без поля notes
  const profileColumns = db.query<{ name: string }, []>("PRAGMA table_info(profile)").all();
  if (!profileColumns.some((col) => col.name === "notes")) {
    db.exec("ALTER TABLE profile ADD COLUMN notes TEXT NOT NULL DEFAULT '';");
  }
};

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

export type Poop = {
  id: number;
  at: string; // ISO UTC — время события
  note: string;
};

export type Sex = "boy" | "girl";

export type Profile = {
  birth_date: string | null; // YYYY-MM-DD, локальная дата рождения
  sex: Sex | null;
  notes: string; // свободные пожелания родителей (например, «хотим увеличить дневной сон»)
};

// -------------------- база одного пользователя --------------------
export type Store = {
  path: string;
  db: Database;

  getActive(): Entry | undefined;
  listEntries(): Entry[];
  listEntriesRange(fromIso: string, toIso: string): Entry[];
  getEntry(id: number): Entry | undefined;
  createEntry(startedAt: string, endedAt: string | null, note?: string): Entry;
  startSleep(startedAt: string, note?: string): Entry | undefined;
  stopSleep(endedAt: string): Entry | undefined;
  updateEntry(id: number, startedAt: string, endedAt: string | null, note: string): Entry | undefined;
  deleteEntry(id: number): boolean;

  listFeedings(): Feeding[];
  getFeeding(id: number): Feeding | undefined;
  listFeedingsRange(fromIso: string, toIso: string): Feeding[];
  createFeeding(at: string, amountMl: number): Feeding;
  updateFeeding(id: number, at: string, amountMl: number): Feeding | undefined;
  deleteFeeding(id: number): boolean;

  listPoops(): Poop[];
  getPoop(id: number): Poop | undefined;
  listPoopsRange(fromIso: string, toIso: string): Poop[];
  createPoop(at: string, note?: string): Poop;
  updatePoop(id: number, at: string, note: string): Poop | undefined;
  deletePoop(id: number): boolean;

  getProfile(): Profile;
  setProfile(birthDate: string | null, sex: Sex | null, notes: string): Profile;
};

export const openStore = (path: string): Store => {
  const resolved = resolve(path);
  mkdirSync(dirname(resolved), { recursive: true });
  const db = new Database(resolved);
  initSchema(db);

  return {
    path: resolved,
    db,

    getActive: () =>
      db
        .query<Entry, []>("SELECT * FROM entries WHERE ended_at IS NULL ORDER BY id DESC LIMIT 1")
        .get() ?? undefined,

    // Без лимита: журнал и обзоры должны показывать всю историю, а не последние 200
    listEntries: () =>
      db.query<Entry, []>("SELECT * FROM entries ORDER BY started_at DESC").all(),

    // Выборка за диапазон дат (границы — ISO-строки, сравнение лексикографическое)
    listEntriesRange: (fromIso, toIso) =>
      db
        .query<Entry, [string, string]>(
          "SELECT * FROM entries WHERE started_at >= ? AND started_at <= ? ORDER BY started_at ASC"
        )
        .all(fromIso, toIso),

    getEntry: (id) =>
      db.query<Entry, [number]>("SELECT * FROM entries WHERE id = ?").get(id) ?? undefined,

    createEntry: (startedAt, endedAt, note = "") =>
      db
        .query<Entry, [string, string | null, string]>(
          "INSERT INTO entries (started_at, ended_at, note) VALUES (?, ?, ?) RETURNING *"
        )
        .get(startedAt, endedAt, note)!,

    // Атомарный старт: вставка происходит только если активного сна нет.
    // SQLite сериализует записи (WAL, один пишущий), поэтому WHERE NOT EXISTS
    // внутри одного INSERT не даёт двум параллельным клиентам открыть два сна.
    startSleep: (startedAt, note = "") =>
      db
        .query<Entry, [string, string | null, string]>(
          `INSERT INTO entries (started_at, ended_at, note)
           SELECT ?, ?, ?
           WHERE NOT EXISTS (SELECT 1 FROM entries WHERE ended_at IS NULL)
           RETURNING *`
        )
        .get(startedAt, null, note) ?? undefined,

    // Атомарный стоп: завершаем единственный активный сон (ended_at IS NULL).
    stopSleep: (endedAt) =>
      db
        .query<Entry, [string]>(
          "UPDATE entries SET ended_at = ? WHERE ended_at IS NULL RETURNING *"
        )
        .get(endedAt) ?? undefined,

    updateEntry: (id, startedAt, endedAt, note) =>
      db
        .query<Entry, [string, string | null, string, number]>(
          "UPDATE entries SET started_at = ?, ended_at = ?, note = ? WHERE id = ? RETURNING *"
        )
        .get(startedAt, endedAt, note, id) ?? undefined,

    deleteEntry: (id) => db.query("DELETE FROM entries WHERE id = ?").run(id).changes > 0,

    // ---------- Питание ----------
    listFeedings: () =>
      db.query<Feeding, []>("SELECT * FROM feedings ORDER BY at DESC").all(),

    getFeeding: (id) =>
      db.query<Feeding, [number]>("SELECT * FROM feedings WHERE id = ?").get(id) ?? undefined,

    listFeedingsRange: (fromIso, toIso) =>
      db
        .query<Feeding, [string, string]>(
          "SELECT * FROM feedings WHERE at >= ? AND at <= ? ORDER BY at ASC"
        )
        .all(fromIso, toIso),

    createFeeding: (at, amountMl) =>
      db
        .query<Feeding, [string, number]>(
          "INSERT INTO feedings (at, amount_ml) VALUES (?, ?) RETURNING *"
        )
        .get(at, amountMl)!,

    updateFeeding: (id, at, amountMl) =>
      db
        .query<Feeding, [string, number, number]>(
          "UPDATE feedings SET at = ?, amount_ml = ? WHERE id = ? RETURNING *"
        )
        .get(at, amountMl, id) ?? undefined,

    deleteFeeding: (id) => db.query("DELETE FROM feedings WHERE id = ?").run(id).changes > 0,

    // ---------- Покаканья ----------
    listPoops: () => db.query<Poop, []>("SELECT * FROM poops ORDER BY at DESC").all(),

    getPoop: (id) =>
      db.query<Poop, [number]>("SELECT * FROM poops WHERE id = ?").get(id) ?? undefined,

    // Выборка за диапазон дат (границы — ISO-строки, сравнение лексикографическое)
    listPoopsRange: (fromIso, toIso) =>
      db
        .query<Poop, [string, string]>(
          "SELECT * FROM poops WHERE at >= ? AND at <= ? ORDER BY at ASC"
        )
        .all(fromIso, toIso),

    createPoop: (at, note = "") =>
      db
        .query<Poop, [string, string]>(
          "INSERT INTO poops (at, note) VALUES (?, ?) RETURNING *"
        )
        .get(at, note)!,

    updatePoop: (id, at, note) =>
      db
        .query<Poop, [string, string, number]>(
          "UPDATE poops SET at = ?, note = ? WHERE id = ? RETURNING *"
        )
        .get(at, note, id) ?? undefined,

    deletePoop: (id) => db.query("DELETE FROM poops WHERE id = ?").run(id).changes > 0,

    // ---------- Профиль малыша ----------
    getProfile: () =>
      db
        .query<Profile, []>("SELECT birth_date, sex, notes FROM profile WHERE id = 1")
        .get() ?? { birth_date: null, sex: null, notes: "" },

    setProfile: (birthDate, sex, notes) =>
      db
        .query<Profile, [string | null, string | null, string]>(
          `INSERT INTO profile (id, birth_date, sex, notes) VALUES (1, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET birth_date = excluded.birth_date, sex = excluded.sex, notes = excluded.notes
           RETURNING birth_date, sex, notes`
        )
        .get(birthDate, sex, notes)!,
  };
};

const stores = new Map<string, Store>();

// Одна база на путь: повторные обращения получают уже открытое соединение
export const getStore = (path: string): Store => {
  const resolved = resolve(path);
  let store = stores.get(resolved);
  if (!store) {
    store = openStore(resolved);
    stores.set(resolved, store);
  }
  return store;
};

// База по умолчанию для режима без авторизации
export const defaultDbPath = resolve(process.env.DB_PATH?.trim() || "sleep.db");