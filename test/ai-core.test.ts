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
  historyWindowStart,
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

test("historyWindowStart не двигается каждый день", () => {
  // Окно истории срезается раз в bucket дней, а не ежедневно:
  // иначе префикс промпта меняется каждые сутки и prefix-кэш модели теряется.
  const base = at(2026, 12, 1, 0);
  const nows = Array.from({ length: 30 }, (_, i) => new Date(base.getTime() + i * 86400000));
  const starts = nows.map((n) => historyWindowStart(n, 14, 7));
  // Граница либо стоит, либо сдвигается сразу на неделю — не «на день»
  for (let i = 1; i < starts.length; i++) {
    const diff = Math.round((starts[i].getTime() - starts[i - 1].getTime()) / 86400000);
    expect([0, 7]).toContain(diff);
  }
  // Истории всегда не меньше 14 дней и не больше 14 + 6
  for (let i = 0; i < nows.length; i++) {
    const days = Math.round((nows[i].getTime() - starts[i].getTime()) / 86400000);
    expect(days).toBeGreaterThanOrEqual(14);
    expect(days).toBeLessThanOrEqual(20);
  }
});

test("historyWindowStart выравнивает границу по bucket", () => {
  // Внутри одного bucket (7 дней) граница одна и та же
  const anchor = historyWindowStart(at(2026, 12, 12), 14, 7);
  expect(anchor.getHours()).toBe(0);
  let bucketStart = at(2026, 12, 12);
  while (
    historyWindowStart(new Date(bucketStart.getTime() - 86400000), 14, 7).getTime() ===
    anchor.getTime()
  ) {
    bucketStart = new Date(bucketStart.getTime() - 86400000);
  }
  const lastDay = new Date(bucketStart.getTime() + 6 * 86400000);
  for (let d = bucketStart; d.getTime() <= lastDay.getTime(); d = new Date(d.getTime() + 86400000)) {
    expect(historyWindowStart(d, 14, 7).getTime()).toBe(anchor.getTime());
  }
  // На следующем bucket граница сдвигается вперёд ровно на 7 дней
  const next = historyWindowStart(new Date(lastDay.getTime() + 86400000), 14, 7);
  expect(Math.round((next.getTime() - anchor.getTime()) / 86400000)).toBe(7);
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
  expect(prompt).toContain("История по дням (без сегодняшнего):");
});

test("buildUserPrompt: изменчивое время — в конце (prefix-кэш модели)", () => {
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
  const timeAt = prompt.indexOf("Текущее локальное время");
  expect(timeAt).toBeGreaterThan(prompt.indexOf("История по дням (без сегодняшнего):"));
  expect(timeAt).toBeGreaterThan(prompt.indexOf("Агрегаты:"));
  // Следующая минута не меняет ни одного символа до строки с временем
  const nextMinute = new Date(now.getTime() + 60000);
  const ctx2 = buildContext({
    sleeps: [],
    feedings: [],
    poops: [],
    active: null,
    profile: { birth_date: "2026-10-07", sex: "girl", notes: "" },
    now: nextMinute,
  });
  const prompt2 = buildUserPrompt(ctx2, { timezone: TZ, forecastDays: 2, now: nextMinute });
  expect(prompt2.slice(0, timeAt)).toBe(prompt.slice(0, timeAt));
});

test("buildUserPrompt: сегодня отдельно, профиль перед сегодняшним днём", () => {
  const now = at(2026, 12, 12, 18);
  const ctx = buildContext({
    sleeps: [
      { started_at: localIso(2026, 12, 11, 9), ended_at: localIso(2026, 12, 11, 10) },
      { started_at: localIso(2026, 12, 12, 9), ended_at: localIso(2026, 12, 12, 10) },
      { started_at: localIso(2026, 12, 12, 13), ended_at: localIso(2026, 12, 12, 14) },
    ],
    feedings: [],
    poops: [],
    active: null,
    profile: { birth_date: "2026-10-07", sex: "girl", notes: "больше дневного сна" },
    now,
  });
  const prompt = buildUserPrompt(ctx, { timezone: TZ, forecastDays: 2, now });

  const pastAt = prompt.indexOf("История по дням (без сегодняшнего):");
  const childAt = prompt.indexOf("Ребёнок: ");
  const todayAt = prompt.indexOf("Сегодня (2026-12-12)");
  const timeAt = prompt.indexOf("Текущее локальное время");
  // Прошлая история — раньше сегодняшнего дня, профиль — между ними
  expect(pastAt).toBeGreaterThan(0);
  expect(pastAt).toBeLessThan(childAt);
  expect(childAt).toBeLessThan(todayAt);
  expect(todayAt).toBeLessThan(timeAt);

  // В «сегодня» только сегодняшние записи, вчерашних там нет
  const todayBlock = prompt.slice(todayAt, prompt.indexOf("Активный сон:"));
  expect(todayBlock).toContain("09:00-10:00");
  expect(todayBlock).not.toContain("2026-12-11");

  // Новая запись за день меняет только хвост, начиная с «Сегодня»
  const later = at(2026, 12, 12, 19);
  const ctx2 = buildContext({
    sleeps: [
      { started_at: localIso(2026, 12, 11, 9), ended_at: localIso(2026, 12, 11, 10) },
      { started_at: localIso(2026, 12, 12, 9), ended_at: localIso(2026, 12, 12, 10) },
      { started_at: localIso(2026, 12, 12, 13), ended_at: localIso(2026, 12, 12, 14) },
      { started_at: localIso(2026, 12, 12, 16), ended_at: localIso(2026, 12, 12, 16, 40) },
    ],
    feedings: [],
    poops: [],
    active: null,
    profile: { birth_date: "2026-10-07", sex: "girl", notes: "больше дневного сна" },
    now: later,
  });
  // Время ушло на час и добавилась запись — пересчитывается только хвост
  // после истории: агрегаты, профиль и сегодняшний блок
  const prompt2 = buildUserPrompt(ctx2, { timezone: TZ, forecastDays: 2, now: later });
  const histEnd = prompt.indexOf("Агрегаты:");
  expect(prompt2.slice(0, histEnd)).toBe(prompt.slice(0, histEnd));
});

test("история в промпте — от старого к новому", () => {
  const now = at(2026, 12, 12, 18);
  // Данные приходят вперемешку — порядок должен восстановиться
  const ctx = buildContext({
    sleeps: [
      { started_at: localIso(2026, 12, 12, 13), ended_at: localIso(2026, 12, 12, 14) },
      { started_at: localIso(2026, 12, 11, 9), ended_at: localIso(2026, 12, 11, 10) },
      { started_at: localIso(2026, 12, 12, 9), ended_at: localIso(2026, 12, 12, 10) },
      { started_at: localIso(2026, 12, 10, 22), ended_at: localIso(2026, 12, 11, 6) },
    ],
    feedings: [
      { at: localIso(2026, 12, 12, 12), amount_ml: 120 },
      { at: localIso(2026, 12, 11, 8), amount_ml: 100 },
      { at: localIso(2026, 12, 12, 7), amount_ml: 110 },
    ],
    poops: [],
    active: null,
    profile: { birth_date: "2026-10-07", sex: "girl", notes: "" },
    now,
  });
  const prompt = buildUserPrompt(ctx, { timezone: TZ, forecastDays: 2, now });

  // Дни — по возрастанию даты
  const keys = ctx.history.map((d) => d.date);
  expect(keys).toEqual([...keys].sort());
  // Внутри дня события — по возрастанию времени
  for (const day of ctx.history) {
    expect(day.sleep).toEqual([...day.sleep].sort());
    expect(day.feedings).toEqual([...day.feedings].sort());
  }
  // В самом тексте промпта вчерашний день раньше сегодняшнего
  const block = prompt.slice(
    prompt.indexOf("История по дням"),
    prompt.indexOf("Агрегаты:")
  );
  expect(block.indexOf("2026-12-10")).toBeLessThan(block.indexOf("2026-12-11"));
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
