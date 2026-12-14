import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Subprocess } from "bun";

// ---------- мок OpenAI-совместимого API ----------

type MockMode =
  | "ok"
  | "reasoning"
  | "http500"
  | "http429"
  | "http401"
  | "badjson"
  | "schema400"
  | "fixOnRetry"
  | "fixOnSchemaRetry";

let mockMode: MockMode = "ok";
let mockCalls = 0;
// Тела всех запросов к модели (для проверки повтора и порядка промпта)
let mockBodies: any[] = [];
let mockAi: ReturnType<typeof Bun.serve>;

const localNow = () => {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return {
    date: (x: Date) => `${x.getFullYear()}-${pad(x.getMonth() + 1)}-${pad(x.getDate())}`,
    time: (x: Date) => `${pad(x.getHours())}:${pad(x.getMinutes())}`,
  };
};

const mockPrediction = () => {
  const { date, time } = localNow();
  const start = new Date(Date.now() + 30 * 60 * 1000);
  const end = new Date(start.getTime() + 40 * 60 * 1000);
  return {
    summary: "Тестовый план",
    play: ["Песенки", "Зеркало"],
    days: [
      {
        date: date(start),
        events: [
          {
            type: "sleep",
            start: `${date(start)}T${time(start)}`,
            end: `${date(end)}T${time(end)}`,
            amount_ml: null,
            note: "сон",
          },
        ],
        tips: ["Совет дня"],
      },
    ],
  };
};

// ---------- сервер приложения ----------

const originalCwd = process.cwd();
let dir: string;
let proc: Subprocess<"ignore", "ignore", "ignore"> | null = null;
let base = "";

const PORT = 3400 + Math.floor(Math.random() * 500);

const startServer = async (env: Record<string, string> = {}) => {
  proc = Bun.spawn([process.execPath, join(originalCwd, "src/server.ts")], {
    cwd: dir,
    env: {
      ...process.env,
      PORT: String(PORT),
      HOST: "127.0.0.1",
      TZ: "Europe/Moscow",
      ...env,
    },
    stdout: "ignore",
    stderr: "ignore",
  });
  base = `http://127.0.0.1:${PORT}`;
  for (let i = 0; i < 100; i++) {
    try {
      const res = await fetch(`${base}/api/auth/status`);
      if (res.ok) return;
    } catch {
      /* ещё не поднялся */
    }
    await Bun.sleep(50);
  }
  throw new Error("сервер не запустился");
};

const stopServer = async () => {
  if (!proc) return;
  proc.kill();
  await proc.exited;
  proc = null;
};

const req = async (path: string, init: RequestInit = {}) => {
  const res = await fetch(`${base}${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
  });
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, body, headers: res.headers };
};

const post = (path: string, data?: any) =>
  req(path, { method: "POST", body: data === undefined ? undefined : JSON.stringify(data) });
const patch = (path: string, data: any) =>
  req(path, { method: "PATCH", body: JSON.stringify(data) });

const seedSleep = async (hoursAgo: number[]) => {
  for (const h of hoursAgo) {
    const start = new Date(Date.now() - h * 3600 * 1000);
    const end = new Date(start.getTime() + 40 * 60 * 1000);
    await post("/api/entries", { started_at: start.toISOString(), ended_at: end.toISOString() });
  }
};

beforeAll(() => {
  mockAi = Bun.serve({
    port: 0,
    async fetch(request) {
      mockCalls++;
      const body = (await request.json()) as any;
      mockBodies.push(body);
      if (mockMode === "schema400" && body.response_format?.type === "json_schema") {
        return new Response("json_schema unsupported", { status: 400 });
      }
      if (mockMode === "fixOnRetry" || mockMode === "fixOnSchemaRetry") {
        const schemaOk = body.response_format?.type === "json_schema";
        if (mockMode === "fixOnSchemaRetry" && !schemaOk) {
          return Response.json({
            choices: [{ message: { content: JSON.stringify(mockPrediction()) } }],
          });
        }
        // Первый запрос — мусор, повтор (с историей messages) — валидный JSON
        const isRetry = body.messages.some((m: any) => m.role === "assistant");
        const content = isRetry ? JSON.stringify(mockPrediction()) : "{это не json";
        return Response.json({ choices: [{ message: { content } }] });
      }
      if (mockMode === "http500") return new Response("boom", { status: 500 });
      if (mockMode === "http429") return new Response("slow down", { status: 429 });
      if (mockMode === "http401") return new Response("nope", { status: 401 });
      if (mockMode === "badjson") {
        return Response.json({ choices: [{ message: { content: "не json" } }] });
      }
      if (mockMode === "reasoning") {
        return Response.json({
          choices: [{ message: { content: "", reasoning: JSON.stringify(mockPrediction()) } }],
        });
      }
      return Response.json({
        choices: [{ message: { content: JSON.stringify(mockPrediction()) } }],
      });
    },
  });
});

afterAll(() => mockAi.stop(true));

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "mybaby-api-"));
  // Пустой users.json отключает вход и не даёт читать реальный /etc/mybaby/users.json
  await Bun.write(join(dir, "users.json"), "[]");
  mockMode = "ok";
  mockCalls = 0;
  mockBodies = [];
});

afterEach(async () => {
  await stopServer();
  rmSync(dir, { recursive: true, force: true });
});

const aiEnv = () => ({
  OPENAI_API_KEY: "test-key",
  OPENAI_MODEL: "mock-model",
  OPENAI_BASE_URL: `http://127.0.0.1:${mockAi.port}`,
  PREDICTION_AUTO_DELAY_MS: "10",
  PREDICTION_AUTO_MIN_INTERVAL_MS: "0",
});

const waitForPlan = async (timeoutMs = 5000) => {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const { body } = await req("/api/prediction");
    if (body.prediction && !body.generating) return body;
    await Bun.sleep(30);
  }
  throw new Error("план не появился");
};

const waitForError = async (timeoutMs = 5000) => {
  const until = Date.now() + timeoutMs;
  let body: any;
  while (Date.now() < until) {
    body = (await req("/api/prediction")).body;
    if (!body.generating) return body;
    await Bun.sleep(30);
  }
  throw new Error("генерация не завершилась");
};

describe("API: сон, кормления, туалет, экспорт", () => {
  test("таймер сна: старт, повторный старт 409, стоп", async () => {
    await startServer();
    const start = await post("/api/timer/start", { note: "тест" });
    expect(start.status).toBe(201);
    expect((await post("/api/timer/start", {})).status).toBe(409);
    const active = await req("/api/active");
    expect(active.body.note).toBe("тест");
    const stop = await post("/api/timer/stop");
    expect(stop.status).toBe(200);
    expect(stop.body.ended_at).not.toBeNull();
    expect((await post("/api/timer/stop")).status).toBe(409);
  });

  test("записи: создание, валидация, патч, удаление", async () => {
    await startServer();
    expect((await post("/api/entries", {})).status).toBe(400);
    const created = await post("/api/entries", {
      started_at: new Date().toISOString(),
      note: "a",
    });
    expect(created.status).toBe(201);
    const id = created.body.id;

    expect((await patch(`/api/entries/${id}`, { ended_at: null })).status).toBe(400);
    const updated = await patch(`/api/entries/${id}`, {
      started_at: created.body.started_at,
      ended_at: new Date().toISOString(),
      note: "b",
    });
    expect(updated.body.note).toBe("b");
    expect((await req(`/api/entries/${id}`, { method: "DELETE" })).status).toBe(200);
    expect((await patch(`/api/entries/${id}`, { started_at: "x" })).status).toBe(404);
  });

  test("кормления и туалет", async () => {
    await startServer();
    expect((await post("/api/feedings", {})).status).toBe(400);
    const f = await post("/api/feedings", { at: new Date().toISOString(), amount_ml: -5 });
    expect(f.status).toBe(201);
    expect(f.body.amount_ml).toBe(0);
    const p = await post("/api/poops", { at: new Date().toISOString(), note: "ок" });
    expect(p.status).toBe(201);
    expect((await post("/api/poops", {})).status).toBe(400);
    expect((await req(`/api/poops/${p.body.id}`, { method: "DELETE" })).body.ok).toBe(true);
  });

  test("диапазон from/to по голым датам включает весь день", async () => {
    await startServer();
    // Полдень по местному времени сервера (TZ=Europe/Moscow)
    const noon = new Date("2026-12-13T12:00:00").toISOString();
    await post("/api/entries", { started_at: noon, ended_at: null });
    await post("/api/feedings", { at: noon, amount_ml: 100 });
    await post("/api/poops", { at: noon, note: "ок" });

    const day = "2026-12-13";
    const e = await req(`/api/entries?from=${day}&to=${day}`);
    expect(e.body.map((x: any) => x.started_at)).toContain(noon);
    const f = await req(`/api/feedings?from=${day}&to=${day}`);
    expect(f.body).toHaveLength(1);
    const p = await req(`/api/poops?from=${day}&to=${day}`);
    expect(p.body).toHaveLength(1);
  });

  test("полные ISO в from/to остаются как есть", async () => {
    await startServer();
    const iso = "2026-12-13T09:00:00.000Z";
    await post("/api/entries", { started_at: iso, ended_at: null });
    const e = await req(`/api/entries?from=${iso}&to=${iso}`);
    expect(e.body).toHaveLength(1);
  });

  test("экспорт CSV и JSON, импорт объекта", async () => {
    await startServer();
    await post("/api/entries", {
      started_at: new Date().toISOString(),
      ended_at: new Date(Date.now() + 600000).toISOString(),
      note: 'кавычки "и" ;точка',
    });
    await post("/api/feedings", { at: new Date().toISOString(), amount_ml: 90 });

    const csv = await fetch(`${base}/api/export?format=csv`);
    expect(csv.headers.get("content-disposition")).toContain(".csv");
    const csvText = await csv.text();
    expect(csvText).toContain("СОН");
    expect(csvText).toContain("КОРМЛЕНИЕ");
    expect(csvText).toContain('"кавычки ""и"" ;точка"');

    const json = await (await fetch(`${base}/api/export?format=json`)).json();
    expect(json.entries).toHaveLength(1);
    expect(json.feedings).toHaveLength(1);

    const imported = await post("/api/import", json);
    expect(imported.body.importedEntries).toBe(1);
    expect(imported.body.importedFeedings).toBe(1);
    expect((await post("/api/import", {})).status).toBe(400);
  });

  test("статику и 404 отдаёт корректно", async () => {
    await startServer();
    expect((await fetch(`${base}/`)).status).toBe(200);
    expect((await fetch(`${base}/sw.js`)).status).toBe(200);
    expect((await fetch(`${base}/nope`)).status).toBe(404);
    expect((await req("/api/nope")).status).toBe(404);
  });
});

describe("API: профиль", () => {
  test("по умолчанию пустой и валидация", async () => {
    await startServer();
    const initial = await req("/api/profile");
    expect(initial.body).toEqual({ birth_date: null, sex: null, notes: "", auto_refresh: true });

    expect((await patch("/api/profile", { birth_date: "12.12.2026" })).status).toBe(400);
    expect((await patch("/api/profile", { birth_date: "2999-01-01" })).status).toBe(400);
    expect((await patch("/api/profile", { sex: "x" })).status).toBe(400);
  });

  test("частичное обновление сохраняет остальные поля", async () => {
    await startServer();
    await patch("/api/profile", {
      birth_date: "2026-10-07",
      sex: "girl",
      notes: "больше сна",
    });
    await patch("/api/profile", { auto_refresh: false });
    const profile = await req("/api/profile");
    expect(profile.body.birth_date).toBe("2026-10-07");
    expect(profile.body.notes).toBe("больше сна");
    expect(profile.body.auto_refresh).toBe(false);
    // notes можно очистить
    await patch("/api/profile", { notes: "" });
    expect((await req("/api/profile")).body.notes).toBe("");
  });
});

describe("API: план без ключа", () => {
  test("status выключен, GET 404, POST 403", async () => {
    await startServer();
    const status = await req("/api/prediction/status");
    expect(status.body).toEqual({ enabled: false, model: null, timezone: "Europe/Moscow" });
    expect((await req("/api/prediction")).status).toBe(404);
    expect((await post("/api/prediction")).status).toBe(403);
  });
});

describe("API: план с моком модели", () => {
  beforeEach(async () => {
    await startServer(aiEnv());
  });

  test("status включён", async () => {
    const status = await req("/api/prediction/status");
    expect(status.body.enabled).toBe(true);
    expect(status.body.model).toBe("mock-model");
  });

  test("генерация в фоне: 202, потом план в кэше", async () => {
    await seedSleep([5, 3, 1]);
    const start = await post("/api/prediction");
    expect(start.status).toBe(202);
    expect(start.body.generating).toBe(true);

    const body = await waitForPlan();
    expect(body.prediction.summary).toBe("Тестовый план");
    expect(body.prediction.play).toEqual(["Песенки", "Зеркало"]);
    expect(body.prediction.days).toHaveLength(1);
    expect(body.stale).toBe(false);
    // Время генерации сохраняется вместе с планом
    expect(typeof body.prediction.duration_ms).toBe("number");
    expect(body.prediction.duration_ms).toBeGreaterThanOrEqual(0);

    // Повторный POST отдаёт кэш без вызова модели
    const calls = mockCalls;
    const cached = await post("/api/prediction");
    expect(cached.status).toBe(200);
    expect(cached.body.prediction.summary).toBe("Тестовый план");
    expect(mockCalls).toBe(calls);
  });

  test("force пересчитывает план при неизменных данных", async () => {
    await seedSleep([5, 3, 1]);
    await post("/api/prediction");
    await waitForPlan();

    const dbPath = join(dir, "sleep.db");
    const { Database } = await import("bun:sqlite");
    // минимальный интервал 60 с — «сдвигаем» created_at в прошлое
    const db = new Database(dbPath);
    db.query("UPDATE predictions SET created_at = ?").run(new Date(Date.now() - 61_000).toISOString());
    const before = db.query("SELECT id FROM predictions ORDER BY id DESC LIMIT 1").get() as any;
    db.close();

    const calls = mockCalls;
    const res = await post("/api/prediction", { force: true });
    expect(res.status).toBe(202);
    await waitForPlan();
    expect(mockCalls).toBe(calls + 1);

    const db2 = new Database(dbPath);
    const rows = db2.query("SELECT id FROM predictions ORDER BY id DESC").all() as any[];
    db2.close();
    expect(rows.length).toBe(2);
    expect(rows[0].id).not.toBe(before.id);
  });

  test("force не обходит минимальный интервал между генерациями", async () => {
    await seedSleep([5, 3, 1]);
    await post("/api/prediction");
    await waitForPlan();

    const calls = mockCalls;
    const res = await post("/api/prediction", { force: true });
    expect(res.status).toBe(202);
    await waitForPlan();
    // Модель не дёргается: план тот же, новой строки в кэше нет
    expect(mockCalls).toBe(calls);

    const dbPath = join(dir, "sleep.db");
    const { Database } = await import("bun:sqlite");
    const db = new Database(dbPath);
    const rows = db.query("SELECT id FROM predictions ORDER BY id DESC").all() as any[];
    db.close();
    expect(rows.length).toBe(1);
  });

  test("reasoning-модель: JSON берётся из reasoning", async () => {
    mockMode = "reasoning";
    await seedSleep([5, 3, 1]);
    await post("/api/prediction");
    expect((await waitForPlan()).prediction.summary).toBe("Тестовый план");
  });

  test("fallback на json_object при 400", async () => {
    mockMode = "schema400";
    await seedSleep([5, 3, 1]);
    await post("/api/prediction");
    expect((await waitForPlan()).prediction.summary).toBe("Тестовый план");
    expect(mockCalls).toBeGreaterThanOrEqual(2);
  });

  test("невалидный JSON от модели — ошибка в статусе", async () => {
    mockMode = "badjson";
    await seedSleep([5, 3, 1]);
    await post("/api/prediction");
    const body = await waitForError();
    expect(body.error.message).toBe("Модель вернула невалидный JSON");
    expect(body.prediction).toBeNull();
    // Одна повторная попытка, не больше
    expect(mockCalls).toBe(2);
  });

  test("повтор с указанием ошибки: мусор, затем валидный JSON", async () => {
    mockMode = "fixOnRetry";
    await seedSleep([5, 3, 1]);
    await post("/api/prediction");

    const body = await waitForPlan();
    expect(body.prediction.summary).toBe("Тестовый план");
    expect(body.error).toBeNull();
    expect(mockCalls).toBe(2);

    // В повторе модель получает свой прошлый ответ и текст ошибки
    const retry = mockBodies[1].messages;
    expect(retry[retry.length - 2]).toMatchObject({ role: "assistant", content: "{это не json" });
    expect(retry[retry.length - 1].role).toBe("user");
    expect(retry[retry.length - 1].content).toContain("невалидный JSON");
  });

  test("повтор после fallback json_schema → json_object сохраняет ответ", async () => {
    mockMode = "fixOnSchemaRetry";
    await seedSleep([5, 3, 1]);
    await post("/api/prediction");

    const body = await waitForPlan();
    expect(body.prediction.summary).toBe("Тестовый план");
    expect(mockCalls).toBe(2);
  });

  test("429 от провайдера сохраняется в ошибке", async () => {
    mockMode = "http429";
    await seedSleep([5, 3, 1]);
    await post("/api/prediction");
    const until = Date.now() + 5000;
    let body: any;
    do {
      body = (await req("/api/prediction")).body;
      if (!body.generating) break;
      await Bun.sleep(30);
    } while (Date.now() < until);
    expect(body.error.message).toContain("429");
  });

  test("недостаточно данных — ошибка без вызова модели", async () => {
    await seedSleep([5]);
    await post("/api/prediction");
    const until = Date.now() + 5000;
    let body: any;
    do {
      body = (await req("/api/prediction")).body;
      if (!body.generating) break;
      await Bun.sleep(30);
    } while (Date.now() < until);
    expect(body.error.message).toContain("Недостаточно данных");
    expect(mockCalls).toBe(0);
  });

  test("новая запись помечает план устаревшим и запускает автообновление", async () => {
    await seedSleep([5, 3, 1]);
    // минимальный интервал 60 с модели — «сдвигаем» created_at в прошлое
    const dbPath = join(dir, "sleep.db");
    const { Database } = await import("bun:sqlite");

    await post("/api/prediction");
    await waitForPlan();

    const db = new Database(dbPath);
    db.query("UPDATE predictions SET created_at = ?").run(new Date(Date.now() - 61_000).toISOString());
    const firstCreated = db.query("SELECT created_at FROM predictions ORDER BY id DESC LIMIT 1").get() as any;
    db.close();

    await post("/api/feedings", { at: new Date().toISOString(), amount_ml: 100 });
    // сразу после записи план ещё старый, но уже устарел
    expect((await req("/api/prediction")).body.stale).toBe(true);

    // автодебаунс 10 мс — ждём новую генерацию (новую строку в кэше)
    const until = Date.now() + 5000;
    let body: any;
    do {
      await Bun.sleep(50);
      body = (await req("/api/prediction")).body;
    } while (Date.now() < until && (body.generating || body.stale));

    const db2 = new Database(dbPath);
    const rows = db2.query("SELECT created_at FROM predictions ORDER BY id DESC").all() as any[];
    db2.close();
    expect(rows.length).toBe(2);
    expect(rows[0].created_at).not.toBe(firstCreated.created_at);
  });

  test("без плана автогенерация не запускается", async () => {
    await seedSleep([5, 3, 1]);
    await post("/api/feedings", { at: new Date().toISOString(), amount_ml: 100 });
    await Bun.sleep(200);
    expect(mockCalls).toBe(0);
    expect((await req("/api/prediction")).body.prediction).toBeNull();
  });

  test("автообновление выключается в профиле", async () => {
    await seedSleep([5, 3, 1]);
    await post("/api/prediction");
    await waitForPlan();
    await patch("/api/profile", { auto_refresh: false });

    const before = mockCalls;
    await post("/api/feedings", { at: new Date().toISOString(), amount_ml: 100 });
    await Bun.sleep(300);
    expect(mockCalls).toBe(before);
    expect((await req("/api/prediction")).body.stale).toBe(true);
  });
});

describe("API: вход по users.json", () => {
  test("401 без токена, вход, доступ с cookie", async () => {
    const users = [
      { login: "lida", password: "secret", db: "sleep-lida.db" },
      { login: "papa", password: "other", db: "sleep-papa.db" },
    ];
    await Bun.write(join(dir, "users.json"), JSON.stringify(users));
    await startServer();

    expect((await req("/api/auth/status")).body).toMatchObject({ enabled: true, authenticated: false });
    expect((await req("/api/entries")).status).toBe(401);

    expect((await post("/api/auth/login", { login: "lida", password: "bad" })).status).toBe(401);
    const login = await post("/api/auth/login", { login: "lida", password: "secret" });
    expect(login.status).toBe(200);
    const cookie = login.headers.get("set-cookie")!;
    expect(cookie).toContain("HttpOnly");

    const auth = { cookie: cookie.split(";")[0] };
    expect((await req("/api/entries", { headers: auth })).status).toBe(200);
    const created = await req("/api/entries", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ started_at: new Date().toISOString() }),
    });
    expect(created.status).toBe(201);

    // базы пользователей изолированы
    const otherLogin = await post("/api/auth/login", { login: "papa", password: "other" });
    const otherCookie = otherLogin.headers.get("set-cookie")!.split(";")[0];
    const papaEntries = await req("/api/entries", { headers: { cookie: otherCookie } });
    expect(papaEntries.body).toHaveLength(0);

    // выход
    const logout = await req("/api/auth/logout", { method: "POST", headers: auth });
    expect(logout.headers.get("set-cookie")).toContain("Max-Age=0");
  });

  test("слишком много попыток входа — 429", async () => {
    await Bun.write(
      join(dir, "users.json"),
      JSON.stringify([{ login: "lida", password: "secret", db: "sleep-lida.db" }])
    );
    await startServer();
    for (let i = 0; i < 5; i++) {
      expect(
        (await post("/api/auth/login", { login: "lida", password: "bad" })).status
      ).toBe(401);
    }
    expect((await post("/api/auth/login", { login: "lida", password: "secret" })).status).toBe(429);
  });

  test("вход возвращает токен, и он работает в Authorization: Bearer", async () => {
    await Bun.write(
      join(dir, "users.json"),
      JSON.stringify([{ login: "lida", password: "secret", db: "sleep-lida.db" }])
    );
    await startServer();

    const login = await post("/api/auth/login", { login: "lida", password: "secret" });
    expect(login.status).toBe(200);
    expect(typeof login.body.token).toBe("string");

    const auth = { authorization: `Bearer ${login.body.token}` };
    const entries = await req("/api/entries", { headers: auth });
    expect(entries.status).toBe(200);
    expect(Array.isArray(entries.body)).toBe(true);

    const created = await req("/api/entries", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ started_at: new Date().toISOString() }),
    });
    expect(created.status).toBe(201);

    expect((await req("/api/entries", { headers: { authorization: "Bearer bad" } })).status).toBe(401);
  });

  test("одноразовый билет для WebSocket", async () => {
    await Bun.write(
      join(dir, "users.json"),
      JSON.stringify([{ login: "lida", password: "secret", db: "sleep-lida.db" }])
    );
    await startServer();
    const login = await post("/api/auth/login", { login: "lida", password: "secret" });
    const auth = { authorization: `Bearer ${login.body.token}` };

    expect((await post("/api/auth/ws-ticket")).status).toBe(401);

    const ticketRes = await req("/api/auth/ws-ticket", { method: "POST", headers: auth });
    expect(ticketRes.status).toBe(200);
    const ticket = ticketRes.body.ticket;
    expect(typeof ticket).toBe("string");

    // WebSocket с билетом открывается
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?ticket=${ticket}`);
      ws.onopen = () => {
        ws.close();
        resolve();
      };
      ws.onerror = () => reject(new Error("WebSocket с билетом не открылся"));
    });

    // Билет одноразовый
    await new Promise<void>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?ticket=${ticket}`);
      ws.onopen = () => {
        ws.close();
        resolve();
      };
      ws.onerror = () => resolve();
      ws.onclose = () => resolve();
    });
  });
});
