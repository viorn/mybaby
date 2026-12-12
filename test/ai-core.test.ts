import { expect, test } from "bun:test";
import {
  ageText,
  buildContext,
  buildUserPrompt,
  childInfo,
  dataHash,
  dateKey,
  extractContent,
  fmtLocal,
  fmtOffset,
  localMidnight,
  localToIso,
} from "../src/ai-core";

const TZ = "Europe/Moscow";

// Фиксированное «сейчас» в локальном времени сервера
const at = (y: number, mo: number, d: number, h = 12, mi = 0) => new Date(y, mo - 1, d, h, mi);

const localIso = (y: number, mo: number, d: number, h = 0, mi = 0) =>
  new Date(Date.UTC(y, mo - 1, d, h - 3, mi)).toISOString();

test("fmtLocal добавляет смещение и минуты", () => {
  const iso = localIso(2026, 12, 12, 22, 30);
  expect(fmtLocal(iso)).toBe("2026-12-12 22:30 +03:00");
  expect(fmtLocal(null)).toBeNull();
});

test("fmtOffset в Москве — UTC+03:00", () => {
  expect(fmtOffset(at(2026, 12, 12))).toBe("UTC+03:00");
});

test("localToIso принимает только корректные локальные времена", () => {
  expect(localToIso("2026-12-12T22:30")).toBe(localIso(2026, 12, 12, 22, 30));
  expect(localToIso("2026-12-12 22:30")).toBe(localIso(2026, 12, 12, 22, 30));
  expect(localToIso("2026-02-30T10:00")).toBeNull(); // нет 30 февраля
  expect(localToIso("2026-12-12T24:00")).toBeNull();
  expect(localToIso("2026-12-12T22:30:00Z")).toBeNull(); // смещения запрещены
  expect(localToIso("2026-12-12T22:30+03:00")).toBeNull();
  expect(localToIso(42)).toBeNull();
});

test("ageText считает месяцы и дни", () => {
  expect(ageText(at(2026, 10, 7), at(2026, 12, 12))).toBe("2 мес. 5 дн.");
  expect(ageText(at(2026, 12, 1), at(2026, 12, 12))).toBe("11 дн.");
  expect(ageText(at(2026, 1, 31), at(2026, 3, 1))).toBe("1 мес. 29 дн.");
});

test("childInfo возвращает null-возраст без даты рождения", () => {
  const info = childInfo({ birth_date: null, sex: "boy", notes: "" }, at(2026, 12, 12));
  expect(info).toEqual({
    birth_date: null,
    age_text: null,
    age_days: null,
    sex: "boy",
    notes: null,
  });
});

test("dateKey и localMidnight работают в локальной зоне", () => {
  expect(dateKey(at(2026, 1, 5, 23, 59))).toBe("2026-01-05");
  const m = localMidnight(3, at(2026, 1, 5, 23, 59));
  expect(dateKey(m)).toBe("2026-01-02");
  expect(m.getHours()).toBe(0);
});

test("buildContext собирает историю по дням и агрегаты", () => {
  const now = at(2026, 12, 12, 18);
  const ctx = buildContext({
    sleeps: [
      { started_at: localIso(2026, 12, 11, 21), ended_at: localIso(2026, 12, 12, 6) },
      { started_at: localIso(2026, 12, 12, 9), ended_at: localIso(2026, 12, 12, 10) },
      { started_at: localIso(2026, 12, 12, 13), ended_at: localIso(2026, 12, 12, 14) },
      // активный сон
      { started_at: localIso(2026, 12, 12, 17, 30), ended_at: null },
    ],
    feedings: [
      { at: localIso(2026, 12, 12, 7), amount_ml: 100 },
      { at: localIso(2026, 12, 12, 10), amount_ml: 120 },
      { at: localIso(2026, 12, 12, 13), amount_ml: 110 },
    ],
    poops: [{ at: localIso(2026, 12, 12, 8) }],
    active: { started_at: localIso(2026, 12, 12, 17, 30), ended_at: null },
    profile: { birth_date: "2026-10-07", sex: "girl", notes: "хотим больше дневного сна" },
    now,
  });

  expect(ctx.sleepCount).toBe(4);
  expect(ctx.recordCount).toBe(8);
  expect(ctx.child.age_text).toBe("2 мес. 5 дн.");
  expect(ctx.child.notes).toBe("хотим больше дневного сна");
  expect(ctx.activeSleep?.start).toBe("2026-12-12 17:30 +03:00");
  expect(ctx.activeSleep?.elapsed_min).toBe(30);

  const today = ctx.history.find((d) => d.date === "2026-12-12")!;
  expect(today.sleep).toContain("17:30-сейчас");
  expect(today.sleep).toContain("09:00-10:00");
  expect(today.feedings).toEqual(["07:00 100ml", "10:00 120ml", "13:00 110ml"]);
  expect(today.poops).toEqual(["08:00"]);

  // ночь через полночь помечается (+1) и считается ночной
  const yesterday = ctx.history.find((d) => d.date === "2026-12-11")!;
  expect(yesterday.sleep).toEqual(["21:00-06:00(+1)"]);
  expect(ctx.stats.nights).toEqual({ count: 1, avg_min: 540 });
  expect(ctx.stats.naps).toEqual({ count: 2, avg_min: 60 });
  expect(ctx.stats.feedings.avg_ml).toBe(110);
  expect(ctx.stats.feedings.avg_interval_min).toBe(180);
  expect(ctx.stats.poops_per_day).toBe(0.5); // 1 туалет на 2 дня истории
});

test("buildContext: пустой журнал не падает", () => {
  const ctx = buildContext({
    sleeps: [],
    feedings: [],
    poops: [],
    active: null,
    profile: { birth_date: null, sex: null, notes: "" },
    now: at(2026, 12, 12),
  });
  expect(ctx.history).toEqual([]);
  expect(ctx.stats.nights.avg_min).toBeNull();
  expect(ctx.stats.feedings.per_day).toBe(0);
});

test("dataHash стабилен и учитывает профиль", () => {
  const base = buildContext({
    sleeps: [],
    feedings: [],
    poops: [],
    active: null,
    profile: { birth_date: "2026-10-07", sex: "girl", notes: "" },
    now: at(2026, 12, 12),
  });
  const meta = { version: 1, timezone: TZ, model: "m", historyDays: 14 };
  expect(dataHash(base, meta)).toBe(dataHash(base, meta));
  expect(dataHash(base, { ...meta, timezone: "UTC" })).not.toBe(dataHash(base, meta));

  const other = { ...base, child: { ...base.child, notes: "другое" } };
  expect(dataHash(other, meta)).not.toBe(dataHash(base, meta));
});

test("buildUserPrompt содержит часовой пояс, ребёнка и даты", () => {
  const now = at(2026, 12, 12, 18);
  const ctx = buildContext({
    sleeps: [],
    feedings: [],
    poops: [],
    active: null,
    profile: { birth_date: "2026-10-07", sex: "girl", notes: "" },
    now,
  });
  const prompt = buildUserPrompt(ctx, { timezone: TZ, forecastDays: 2, now });
  expect(prompt).toContain("Europe/Moscow (UTC+03:00)");
  expect(prompt).toContain("Ребёнок: ");
  expect(prompt).toContain("2026-12-12, 2026-12-13");
  expect(prompt).toContain("История по дням:");
});

test("extractContent берёт content, затем reasoning, иначе ошибка", () => {
  expect(extractContent({ choices: [{ message: { content: '{"a":1}' } }] })).toBe('{"a":1}');
  expect(
    extractContent({ choices: [{ message: { content: "", reasoning: '{"a":2}' } }] })
  ).toBe('{"a":2}');
  expect(() => extractContent({ choices: [{ message: { content: "" } }] })).toThrow(
    "Модель вернула пустой ответ"
  );
  expect(() => extractContent({})).toThrow("Модель вернула пустой ответ");
});
