import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore, type Store } from "../src/db";

let dir: string;
let store: Store;

const iso = (h: number, m = 0) => new Date(2026, 11, 12, h, m).toISOString();

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mybaby-db-"));
  store = openStore(join(dir, "test.db"));
});

afterEach(() => {
  store.db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("сон", () => {
  test("старт и стоп активного сна", () => {
    const started = store.startSleep(iso(10))!;
    expect(started.ended_at).toBeNull();
    expect(store.getActive()?.id).toBe(started.id);

    const stopped = store.stopSleep(iso(11))!;
    expect(stopped.ended_at).toBe(iso(11));
    expect(store.getActive()).toBeUndefined();
  });

  test("два активных сна одновременно не создаются", () => {
    expect(store.startSleep(iso(10))).toBeDefined();
    expect(store.startSleep(iso(10, 5))).toBeUndefined();
    expect(store.listEntries()).toHaveLength(1);
  });

  test("update/delete записи сна", () => {
    const e = store.createEntry(iso(9), iso(10), "утро");
    const updated = store.updateEntry(e.id, iso(9, 30), null, "сон до сих пор")!;
    expect(updated.started_at).toBe(iso(9, 30));
    expect(updated.ended_at).toBeNull();
    expect(store.deleteEntry(e.id)).toBe(true);
    expect(store.getEntry(e.id)).toBeUndefined();
  });

  test("выборка за диапазон и сортировка", () => {
    store.createEntry(iso(9), iso(10));
    store.createEntry(iso(13), iso(14));
    store.createEntry(new Date(2026, 11, 11, 21).toISOString(), iso(6));
    const all = store.listEntries();
    expect(all).toHaveLength(3);
    // по убыванию старта
    expect(all[0].started_at).toBe(iso(13));

    const range = store.listEntriesRange(iso(8), iso(15));
    expect(range.map((e) => e.started_at)).toEqual([iso(9), iso(13)]);
  });
});

describe("кормления", () => {
  test("создание, правка, удаление", () => {
    const f = store.createFeeding(iso(8), 100);
    expect(f.amount_ml).toBe(100);
    expect(store.listFeedings()[0].id).toBe(f.id);

    const updated = store.updateFeeding(f.id, iso(8, 30), 110)!;
    expect(updated.amount_ml).toBe(110);
    expect(store.listFeedingsRange(iso(8), iso(9))).toHaveLength(1);
    expect(store.deleteFeeding(f.id)).toBe(true);
    expect(store.listFeedings()).toHaveLength(0);
  });
});

describe("туалет", () => {
  test("создание, правка, удаление", () => {
    const p = store.createPoop(iso(8), "утро");
    expect(p.note).toBe("утро");
    const updated = store.updatePoop(p.id, iso(9), "")!;
    expect(updated.at).toBe(iso(9));
    expect(store.deletePoop(p.id)).toBe(true);
    expect(store.listPoops()).toHaveLength(0);
  });
});

describe("профиль", () => {
  test("по умолчанию пустой, автообновление включено", () => {
    expect(store.getProfile()).toEqual({
      birth_date: null,
      sex: null,
      notes: "",
      auto_refresh: true,
    });
  });

  test("сохранение и повторное обновление", () => {
    store.setProfile("2026-10-07", "girl", "больше дневного сна", true);
    store.setProfile("2026-10-08", "boy", "", false);
    expect(store.getProfile()).toEqual({
      birth_date: "2026-10-08",
      sex: "boy",
      notes: "",
      auto_refresh: false,
    });
  });

  test("миграция старой схемы профиля без notes/auto_refresh", () => {
    store.db.exec("DROP TABLE profile;");
    store.db.exec("CREATE TABLE profile (id INTEGER PRIMARY KEY CHECK (id = 1), birth_date TEXT, sex TEXT);");
    store.db.exec("INSERT INTO profile (id, birth_date, sex) VALUES (1, '2026-01-01', 'girl');");
    store.db.close();

    store = openStore(join(dir, "test.db"));
    expect(store.getProfile()).toEqual({
      birth_date: "2026-01-01",
      sex: "girl",
      notes: "",
      auto_refresh: true,
    });
  });
});
