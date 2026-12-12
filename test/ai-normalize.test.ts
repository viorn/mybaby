import { describe, expect, test } from "bun:test";
import { AiError, normalize, parseModelJson } from "../src/ai-core";

const at = (y: number, mo: number, d: number, h = 12, mi = 0) => new Date(y, mo - 1, d, h, mi);
const NOW = at(2026, 12, 12, 18);
const opts = { defaultSleepMin: 40, forecastDays: 2, now: NOW };

const day = (date: string, events: any[], tips: string[] = []) => ({ date, events, tips });
const sleep = (start: string, end: string | null = null) => ({
  type: "sleep",
  start,
  end,
  amount_ml: null,
  note: null,
});

describe("normalize", () => {
  test("принимает корректный ответ и переводит времена в UTC", () => {
    const result = normalize(
      {
        summary: "  план  ",
        play: ["петь песенки", "  ", "зеркало"],
        days: [
          day("2026-12-12", [sleep("2026-12-12T20:00", "2026-12-12T21:00")], ["совет"]),
          day("2026-12-13", [
            { type: "feeding", start: "2026-12-13T07:00", end: null, amount_ml: 110, note: "утро" },
          ]),
        ],
      },
      opts
    );
    expect(result.summary).toBe("план");
    expect(result.play).toEqual(["петь песенки", "зеркало"]);
    expect(result.days).toHaveLength(2);
    expect(result.days[0].events[0].start).toBe("2026-12-12T17:00:00.000Z");
    expect(result.days[1].events[0].amount_ml).toBe(110);
    expect(result.days[1].events[0].note).toBe("утро");
  });

  test("отбрасывает времена со смещением: модель конвертировала пояс", () => {
    const result = normalize(
      {
        summary: "",
        days: [
          day("2026-12-12", [
            sleep("2026-12-12T20:00+03:00", "2026-12-12T21:00+03:00"),
            { type: "feeding", start: "2026-12-12T19:00Z", amount_ml: 100 },
            sleep("2026-12-12T20:00", "2026-12-12T21:00"), // данные в локальном времени (без смещения) — корректны
          ]),
        ],
      },
      opts
    );
    expect(result.days[0].events).toHaveLength(1);
    expect(result.days[0].events[0].type).toBe("sleep");
    expect(result.days[0].events[0].start).toBe("2026-12-12T17:00:00.000Z");
  });

  test("без событий — ошибка", () => {
    expect(() =>
      normalize({ summary: "", days: [day("2026-12-12", [sleep("2026-12-12T20:00+03:00")])] }, opts)
    ).toThrow("без событий");
  });

  test("нет дней — ошибка", () => {
    expect(() => normalize({ days: [] }, opts)).toThrow("ни одного дня");
    expect(() => normalize(null, opts)).toThrow(AiError);
  });

  test("сон без end получает типичную длительность", () => {
    const result = normalize(
      { summary: "", days: [day("2026-12-13", [sleep("2026-12-13T10:00")])] },
      opts
    );
    expect(result.days[0].events[0].end).toBe("2026-12-13T07:40:00.000Z"); // 10:40 MSK
  });

  test("сон длиннее 12 часов отбрасывается, ставится дефолт", () => {
    const result = normalize(
      { summary: "", days: [day("2026-12-13", [sleep("2026-12-13T01:00", "2026-12-13T23:00")])] },
      opts
    );
    expect(result.days[0].events[0].end).toBe("2026-12-12T22:40:00.000Z"); // 01:00 + 40 мин
  });

  test("сон, оканчивающийся раньше начала, исправляется дефолтом", () => {
    const result = normalize(
      { summary: "", days: [day("2026-12-13", [sleep("2026-12-13T14:00", "2026-12-13T13:00")])] },
      opts
    );
    expect(result.days[0].events[0].end).toBe("2026-12-13T11:40:00.000Z"); // 14:40 MSK
  });

  test("события в прошлом и слишком далеко в будущем отбрасываются", () => {
    const result = normalize(
      {
        summary: "",
        days: [
          day("2026-12-12", [
            // давно ушедшее время
            sleep("2026-12-12T03:00", "2026-12-12T04:00"),
            // слишком далеко в будущем
            sleep("2026-12-20T10:00", "2026-12-20T11:00"),
            sleep("2026-12-13T10:00", "2026-12-13T11:00"),
          ]),
          day("2026-12-20", [sleep("2026-12-20T10:00", "2026-12-20T11:00")]),
          day("2026-12-13", [
            sleep("2026-12-13T10:00", "2026-12-13T11:00"),
            sleep("2026-12-20T10:00", "2026-12-20T11:00"), // слишком далеко
          ]),
        ],
      },
      opts
    );
    // дни без событий сохраняются, события из прошлого/далёкого будущего отбрасываются
    expect(result.days.map((d) => d.date)).toEqual(["2026-12-12", "2026-12-20"]);
    expect(result.days[0].events).toHaveLength(1);
    expect(result.days[0].events[0].start).toBe("2026-12-13T07:00:00.000Z");
    expect(result.days[1].events).toEqual([]);
  });

  test("если все события отброшены — ошибка", () => {
    expect(() =>
      normalize(
        {
          summary: "",
          days: [
            day("2026-12-12", [sleep("2026-12-12T03:00", "2026-12-12T04:00")]),
            day("2026-12-20", [sleep("2026-12-20T10:00", "2026-12-20T11:00")]),
          ],
        },
        opts
      )
    ).toThrow("без событий");
  });

  test("берёт только первые N дней и сортирует события", () => {
    const result = normalize(
      {
        summary: "",
        days: [
          day("2026-12-13", [
            { type: "feeding", start: "2026-12-13T15:00", amount_ml: 100 },
            { type: "feeding", start: "2026-12-13T08:00", amount_ml: 90 },
          ]),
          day("2026-12-14", [sleep("2026-12-14T10:00", "2026-12-14T11:00")]),
          day("2026-12-15", [sleep("2026-12-15T10:00", "2026-12-15T11:00")]),
        ],
      },
      opts
    );
    expect(result.days.map((d) => d.date)).toEqual(["2026-12-13", "2026-12-14"]);
    expect(result.days[0].events.map((e) => e.start.slice(11, 16))).toEqual(["05:00", "12:00"]);
  });

  test("обрезает длинные поля и лимиты", () => {
    const longNote = "x".repeat(500);
    const result = normalize(
      {
        summary: "",
        play: Array.from({ length: 10 }, (_, i) => `игра ${i}`),
        days: [
          day(
            "2026-12-13",
            [
              { type: "feeding", start: "2026-12-13T08:00", amount_ml: -50, note: longNote },
              { type: "other", start: "2026-12-13T09:00" },
              sleep("2026-12-13T10:00", "2026-12-13T11:00"),
            ],
            ["t1", "t2", "t3", "t4", "t5", "t6", "t7", 42 as any]
          ),
        ],
      },
      opts
    );
    expect(result.play).toHaveLength(6);
    const [feed, sl] = result.days[0].events;
    expect(feed.amount_ml).toBe(0);
    expect(feed.note).toHaveLength(200);
    expect(sl.type).toBe("sleep");
    expect(result.days[0].tips).toHaveLength(5);
  });
});

describe("parseModelJson", () => {
  test("обычный JSON", () => {
    expect(parseModelJson('{"a":1}')).toEqual({ a: 1 });
  });

  test("JSON в markdown-блоке", () => {
    expect(parseModelJson('```json\n{"a":2}\n```')).toEqual({ a: 2 });
    expect(parseModelJson('```\n{"a":3}\n```')).toEqual({ a: 3 });
  });

  test("невалидный JSON — AiError", () => {
    expect(() => parseModelJson("не json")).toThrow("невалидный JSON");
  });
});
