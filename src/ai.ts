// ---------- Предсказание распорядка через LLM ----------
// Экран «Предсказание» доступен, только если заданы OPENAI_API_KEY и OPENAI_MODEL.
// Времена ввода/вывода — локальные («стенные») часы сервера; модели их
// конвертировать запрещено. В БД/API прогноз хранится уже в ISO UTC.
import type { Store } from "./db";

const API_KEY = process.env.OPENAI_API_KEY?.trim() ?? "";
const MODEL = process.env.OPENAI_MODEL?.trim() ?? "";
const BASE_URL = (process.env.OPENAI_BASE_URL?.trim() || "https://api.openai.com").replace(/\/+$/, "");

// Необязательные параметры для конкретного провайдера:
// OPENAI_REASONING_EFFORT=none|low|medium|high — отключить/уменьшить рассуждения.
// OPENAI_EXTRA_BODY — JSON, который мержится в тело запроса, например для LocalAI/Qwen:
//   {"chat_template_kwargs":{"enable_thinking":false}}
const REASONING_EFFORT = process.env.OPENAI_REASONING_EFFORT?.trim() || "";
// Таймаут ответа модели; для локальных моделей можно увеличить (до 240 с)
export const requestTimeoutMs = Math.min(
  240_000,
  Math.max(5_000, Number(process.env.OPENAI_TIMEOUT_MS) || 60_000)
);
const EXTRA_BODY: Record<string, unknown> = (() => {
  const raw = process.env.OPENAI_EXTRA_BODY?.trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {
    /* ниже предупреждение */
  }
  console.warn("[prediction] OPENAI_EXTRA_BODY: ожидается JSON-объект, параметр игнорируется");
  return {};
})();

export const predictionEnabled = Boolean(API_KEY && MODEL);
export const predictionModel = MODEL;
export const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;

const HISTORY_DAYS = 14; // сколько дней истории отдаём модели
const FORECAST_DAYS = 2; // на сколько дней вперёд прогноз
const TTL_MS = 6 * 3600 * 1000; // свежесть кэша
const MIN_INTERVAL_MS = 60 * 1000; // не чаще одной генерации в минуту
const PROMPT_VERSION = 4;

// ---------- время ----------

const pad = (n: number) => String(n).padStart(2, "0");

// ISO UTC -> «2026-12-12 22:30 +03:00» (одназначно, с offset)
const fmtLocal = (iso: string | null) => {
  if (!iso) return null;
  const d = new Date(iso);
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  const abs = Math.abs(off);
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())} ${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
};

const fmtOffset = () => {
  const off = -new Date().getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  const abs = Math.abs(off);
  return `UTC${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
};

// «YYYY-MM-DDTHH:MM» (локальные часы) -> ISO UTC; null при неверном формате
const localToIso = (s: unknown): string | null => {
  if (typeof s !== "string") return null;
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})$/);
  if (!m) return null;
  const [y, mo, d, h, min] = [m[1], m[2], m[3], m[4], m[5]].map(Number);
  const date = new Date(y, mo - 1, d, h, min);
  if (date.getFullYear() !== y || date.getMonth() !== mo - 1 || date.getDate() !== d) return null;
  return date.toISOString();
};

// ---------- подготовка данных ----------

const localMidnight = (daysAgo: number) => {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - daysAgo);
  return d;
};

const hm = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const dateKey = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

// Возраст словами: «2 мес. 5 дн.»; для новорождённых — в днях
const ageText = (birth: Date): string => {
  const now = new Date();
  let months =
    (now.getFullYear() - birth.getFullYear()) * 12 + (now.getMonth() - birth.getMonth());
  let days = now.getDate() - birth.getDate();
  if (days < 0) {
    months -= 1;
    days += new Date(now.getFullYear(), now.getMonth(), 0).getDate();
  }
  if (months < 1) {
    return `${Math.max(0, Math.floor((now.getTime() - birth.getTime()) / 86400000))} дн.`;
  }
  return `${months} мес. ${days} дн.`;
};

type DayHistory = { date: string; sleep: string[]; feedings: string[]; poops: string[] };

const collectContext = (store: Store) => {
  const from = localMidnight(HISTORY_DAYS).toISOString();
  const to = new Date(localMidnight(-1).getTime() - 1).toISOString(); // до конца сегодняшнего дня
  const sleeps = store.listEntriesRange(from, to);
  const feedings = store.listFeedingsRange(from, to);
  const poops = store.listPoopsRange(from, to);
  const active = store.getActive();

  const profile = store.getProfile();
  const birth = profile.birth_date ? new Date(`${profile.birth_date}T00:00:00`) : null;
  const child =
    birth && !Number.isNaN(birth.getTime())
      ? {
          birth_date: profile.birth_date,
          age_text: ageText(birth),
          age_days: Math.max(0, Math.floor((Date.now() - birth.getTime()) / 86400000)),
          sex: profile.sex,
          notes: profile.notes || null,
        }
      : {
          birth_date: null,
          age_text: null,
          age_days: null,
          sex: profile.sex,
          notes: profile.notes || null,
        };

  // Компактная история по дням вместо полных записей: экономит токены
  // и время локальных моделей. Времена — только «стенные» ЧЧ:ММ.
  const days = new Map<string, DayHistory>();
  const dayFor = (d: Date) => {
    const key = dateKey(d);
    let day = days.get(key);
    if (!day) {
      day = { date: key, sleep: [], feedings: [], poops: [] };
      days.set(key, day);
    }
    return day;
  };

  const durations: { minutes: number; night: boolean }[] = [];
  for (const e of sleeps) {
    const s = new Date(e.started_at);
    const en = e.ended_at ? new Date(e.ended_at) : null;
    // Для активного сна не подставляем текущее время: иначе хэш данных
    // меняется каждую минуту и кэш всегда считается устаревшим
    const crosses = en ? dateKey(s) !== dateKey(en) : false;
    dayFor(s).sleep.push(`${hm(s)}-${en ? hm(en) : "сейчас"}${crosses ? "(+1)" : ""}`);
    if (en) {
      durations.push({
        minutes: Math.max(0, Math.round((en.getTime() - s.getTime()) / 60000)),
        night: s.getHours() >= 18 || s.getHours() < 6,
      });
    }
  }
  for (const f of feedings) dayFor(new Date(f.at)).feedings.push(`${hm(new Date(f.at))} ${f.amount_ml}ml`);
  for (const p of poops) dayFor(new Date(p.at)).poops.push(hm(new Date(p.at)));

  const history = [...days.values()].sort((a, b) => a.date.localeCompare(b.date));

  // ---------- агрегаты ----------
  const avg = (arr: number[]) =>
    arr.length ? Math.round(arr.reduce((a, b) => a + b, 0) / arr.length) : null;

  let awakeSum = 0;
  let awakeCount = 0;
  for (let i = 1; i < sleeps.length; i++) {
    const prev = sleeps[i - 1];
    const cur = sleeps[i];
    if (!prev.ended_at) continue;
    const gapMin = (new Date(cur.started_at).getTime() - new Date(prev.ended_at).getTime()) / 60000;
    const hour = new Date(cur.started_at).getHours();
    if (gapMin >= 10 && gapMin <= 480 && hour >= 6 && hour <= 21) {
      awakeSum += gapMin;
      awakeCount++;
    }
  }

  let feedGapSum = 0;
  let feedGapCount = 0;
  for (let i = 1; i < feedings.length; i++) {
    const gapMin = (new Date(feedings[i].at).getTime() - new Date(feedings[i - 1].at).getTime()) / 60000;
    if (gapMin >= 30 && gapMin <= 720) {
      feedGapSum += gapMin;
      feedGapCount++;
    }
  }

  const nights = durations.filter((d) => d.night).map((d) => d.minutes);
  const naps = durations.filter((d) => !d.night).map((d) => d.minutes);

  const stats = {
    nights: { count: nights.length, avg_min: avg(nights) },
    naps: { count: naps.length, avg_min: avg(naps) },
    awake_window_avg_min: awakeCount ? Math.round(awakeSum / awakeCount) : null,
    feedings: {
      count: feedings.length,
      avg_ml: avg(feedings.map((f) => f.amount_ml)),
      avg_interval_min: feedGapCount ? Math.round(feedGapSum / feedGapCount) : null,
      per_day: history.length ? Number((feedings.length / history.length).toFixed(1)) : 0,
    },
    poops_per_day: history.length ? Number((poops.length / history.length).toFixed(1)) : 0,
  };

  return {
    now: fmtLocal(new Date().toISOString()),
    activeSleep: active
      ? {
          start: fmtLocal(active.started_at),
          elapsed_min: Math.round((Date.now() - new Date(active.started_at).getTime()) / 60000),
        }
      : null,
    child,
    history,
    stats,
    sleepCount: sleeps.length,
    recordCount: sleeps.length + feedings.length + poops.length,
  };
};

const dataHash = (ctx: ReturnType<typeof collectContext>) => {
  const payload = JSON.stringify({
    v: PROMPT_VERSION,
    tz: timezone,
    model: MODEL,
    days: HISTORY_DAYS,
    child: ctx.child,
    history: ctx.history,
    stats: ctx.stats,
    // Не включаем elapsed_min: длительность активного сна меняется ежесекундно
    active: ctx.activeSleep ? ctx.activeSleep.start : null,
  });
  return new Bun.CryptoHasher("sha256").update(payload).digest("hex");
};

// ---------- промпт ----------

const SYSTEM_PROMPT = `Ты — помощник родителей новорождённого и младенца. По журналу сна, кормлений и подгузников за прошедшие дни построй реалистичный ожидаемый распорядок на ближайшие дни.

Правила по времени (критично):
- Все времена в журнале УЖЕ в локальном часовом поясе семьи; смещение указано только в заголовке. Не пересчитывай пояса, не сдвигай часы.
- Формат истории: sleep — интервалы «ЧЧ:ММ-ЧЧ:ММ» («(+1)» — сон через полночь); feedings — «ЧЧ:ММ объём_мл»; poops — «ЧЧ:ММ».
- В ответе НЕ используй Z, UTC и смещения. Времена — только локальные «стенные» часы в формате YYYY-MM-DDTHH:MM.
- Ночь — это 21:00–07:00. Если ребёнок спит ночью, не переноси этот сон в дневные часы.
- События указывай только внутри запрошенных дат и в хронологическом порядке.

Правила прогноза:
- Учитывай возраст малыша (child.age_text / age_days) и пол (child.sex). Советы, нормы сна и кормлений должны соответствовать возрасту.
- Если пол не указан (child.sex = null), используй нейтральные формулировки: «малыш», «ребёнок».
- Если в child.notes есть пожелания родителей (например, «хотим увеличить дневной сон»), обязательно учитывай их в tips и в плане: советы должны помогать достичь этой цели, но без гарантий и без медицинских обещаний.
- Опирайся на наблюдаемые интервалы: длительность сна, время от пробуждения до следующего сна, интервалы и объёмы кормлений.
- Прогноз на текущий день и следующий: строй от «сейчас» (текущее локальное время).
- Для сна указывай start и end; для кормления — start и amount_ml; для подгузника — start.
- В tips — 2–4 коротких практичных совета родителям по режиму.
- В play — 3–5 коротких идей, как играть и общаться с малышом с учётом возраста: тактильный контакт, разговоры и песенки, выкладывание на живот, слежение за игрушкой, простые игры. Без экранов для детей до 2 лет; идеи должны быть безопасными.
- Это ориентир, а не медицинская рекомендация.
- Ответ — ТОЛЬКО JSON-объект без markdown и пояснений: {"summary": "...", "play": ["..."], "days": [{"date": "YYYY-MM-DD", "events": [{"type": "sleep|feeding|poop", "start": "YYYY-MM-DDTHH:MM", "end": "YYYY-MM-DDTHH:MM или null", "amount_ml": "число или null", "note": "строка или null"}], "tips": ["..."]}]}`;

const buildUserPrompt = (ctx: ReturnType<typeof collectContext>) => {
  const today = fmtLocal(new Date().toISOString())!.slice(0, 10);
  const dates = Array.from({ length: FORECAST_DAYS }, (_, i) => {
    const d = new Date();
    d.setDate(d.getDate() + i);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  });
  return [
    `Часовой пояс семьи: ${timezone} (${fmtOffset()}).`,
    `Текущее локальное время: ${ctx.now}.`,
    `Ребёнок: ${JSON.stringify(ctx.child)}.`,
    `Даты прогноза: ${dates.join(", ")} (сегодня — ${today}).`,
    `Запрос: прогноз на ${FORECAST_DAYS} дня — дни ${dates.join(" и ")}.`,
    "",
    `Агрегаты: ${JSON.stringify(ctx.stats)}`,
    "История по дням:",
    JSON.stringify(
      {
        active_sleep: ctx.activeSleep,
        days: ctx.history,
      },
      null,
      0
    ),
  ].join("\n");
};

// ---------- схема ответа ----------

const EVENT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    type: { type: "string", enum: ["sleep", "feeding", "poop"] },
    start: { type: "string", description: "Локальное время YYYY-MM-DDTHH:MM" },
    end: { type: ["string", "null"], description: "Локальное время окончания для сна" },
    amount_ml: { type: ["number", "null"], description: "Объём кормления, мл" },
    note: { type: ["string", "null"] },
  },
  required: ["type", "start", "end", "amount_ml", "note"],
};

const RESPONSE_SCHEMA = {
  name: "prediction",
  strict: true,
  schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      summary: { type: "string" },
      play: { type: "array", items: { type: "string" } },
      days: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            date: { type: "string" },
            events: { type: "array", items: EVENT_SCHEMA },
            tips: { type: "array", items: { type: "string" } },
          },
          required: ["date", "events", "tips"],
        },
      },
    },
    required: ["summary", "play", "days"],
  },
};

// ---------- вызов модели ----------

export type PredictedEvent = {
  type: "sleep" | "feeding" | "poop";
  start: string; // ISO UTC
  end: string | null;
  amount_ml: number | null;
  note: string;
};

export type PredictedDay = { date: string; events: PredictedEvent[]; tips: string[] };

export type Prediction = {
  summary: string;
  play: string[];
  days: PredictedDay[];
  created_at: string; // ISO UTC
  model: string;
  timezone: string;
  hash: string; // хэш исходных данных (не показывается в UI)
};

class AiError extends Error {
  status: number;
  constructor(message: string, status = 502) {
    super(message);
    this.status = status;
  }
}

const callModel = async (ctx: ReturnType<typeof collectContext>): Promise<unknown> => {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), requestTimeoutMs);
  try {
    const send = (responseFormat: object) => {
      const body: Record<string, unknown> = {
        model: MODEL,
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: buildUserPrompt(ctx) },
        ],
        response_format: responseFormat,
      };
      if (REASONING_EFFORT) body.reasoning_effort = REASONING_EFFORT;
      Object.assign(body, EXTRA_BODY);
      return fetch(`${BASE_URL}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${API_KEY}`,
        },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
    };

    let res = await send({ type: "json_schema", json_schema: RESPONSE_SCHEMA });
    // Не все OpenAI-совместимые провайдеры умеют json_schema — пробуем json_object
    if (res.status === 400 || res.status === 422) {
      res = await send({ type: "json_object" });
    }

    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      // Не логируем тело целиком: там может быть чувствительный контекст
      console.error(`[prediction] LLM HTTP ${res.status}: ${detail.slice(0, 300)}`);
      if (res.status === 401 || res.status === 403)
        throw new AiError("OpenAI отклонил ключ или модель (401/403)", 502);
      if (res.status === 429) throw new AiError("Лимит запросов к OpenAI исчерпан (429)", 429);
      throw new AiError(`Ошибка OpenAI: HTTP ${res.status}`, 502);
    }

    const data = (await res.json()) as any;
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== "string") throw new AiError("Модель вернула пустой ответ");
    // некоторые модели оборачивают JSON в markdown-блок
    const cleaned = content.trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/, "").trim();
    return JSON.parse(cleaned);
  } catch (e: any) {
    if (e instanceof AiError) throw e;
    if (e?.name === "AbortError") throw new AiError(`Модель не ответила за ${Math.round(requestTimeoutMs / 1000)} секунд`, 504);
    if (e instanceof SyntaxError) throw new AiError("Модель вернула невалидный JSON");
    console.error(`[prediction] сеть: ${e?.message ?? e}`);
    throw new AiError("Не удалось связаться с OpenAI");
  } finally {
    clearTimeout(timer);
  }
};

// ---------- валидация / нормализация ответа ----------

const hasOffset = (s: string) => /[zZ]$|[+-]\d{2}:?\d{2}$/.test(s.trim());

const normalize = (
  raw: any,
  defaultSleepMin: number
): { summary: string; play: string[]; days: PredictedDay[] } => {
  const summary = typeof raw?.summary === "string" ? raw.summary.trim() : "";
  const play = (Array.isArray(raw?.play) ? raw.play : [])
    .filter((t: any) => typeof t === "string" && t.trim())
    .map((t: string) => t.trim().slice(0, 300))
    .slice(0, 6);
  const rawDays = Array.isArray(raw?.days) ? raw.days : [];
  if (rawDays.length === 0) throw new AiError("Модель не вернула ни одного дня");

  const nowTs = Date.now() - 12 * 3600 * 1000; // небольшой запас на «сегодня с утра»
  const limitTs = nowTs + (FORECAST_DAYS + 2) * 24 * 3600 * 1000;

  const days: PredictedDay[] = [];
  for (const rd of rawDays.slice(0, FORECAST_DAYS)) {
    if (typeof rd?.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(rd.date)) continue;
    const events: PredictedEvent[] = [];
    for (const re of Array.isArray(rd.events) ? rd.events : []) {
      const type = re?.type;
      if (type !== "sleep" && type !== "feeding" && type !== "poop") continue;
      if (typeof re.start !== "string" || hasOffset(re.start)) continue; // Z/offset — модель конвертировала
      const start = localToIso(re.start);
      if (!start) continue;
      const startTs = new Date(start).getTime();
      if (startTs < nowTs || startTs > limitTs) continue;

      let end: string | null = null;
      if (type === "sleep") {
        if (typeof re.end === "string" && !hasOffset(re.end)) {
          const parsed = localToIso(re.end);
          const dur = parsed ? new Date(parsed).getTime() - startTs : 0;
          // Реалистичный сон: не длиннее 12 часов
          if (parsed && dur > 0 && dur <= 12 * 3600 * 1000) end = parsed;
        }
        // Модели иногда не заполняют end — подставляем типичную длительность
        if (!end) end = new Date(startTs + defaultSleepMin * 60 * 1000).toISOString();
      }

      const amount =
        type === "feeding" && typeof re.amount_ml === "number" && isFinite(re.amount_ml)
          ? Math.max(0, Math.round(re.amount_ml))
          : null;

      events.push({
        type,
        start,
        end,
        amount_ml: amount,
        note: typeof re.note === "string" ? re.note.slice(0, 200) : "",
      });
    }
    events.sort((a, b) => a.start.localeCompare(b.start));
    days.push({
      date: rd.date,
      events,
      tips: (Array.isArray(rd.tips) ? rd.tips : []).filter((t: any) => typeof t === "string").slice(0, 5),
    });
  }
  if (days.length === 0) throw new AiError("Модель вернула прогноз в неверном формате");
  if (!days.some((d) => d.events.length > 0))
    throw new AiError("Модель вернула прогноз без событий");
  return { summary, play, days };
};

// ---------- кэш ----------

// ---------- кэш (отдельный для каждой базы пользователя) ----------

const rowToPrediction = (row: any): Prediction => ({
  ...JSON.parse(row.payload),
  created_at: row.created_at,
  hash: row.data_hash,
});

export const getLastPrediction = (store: Store): Prediction | null => {
  const row = store.db
    .query<any, []>("SELECT * FROM predictions ORDER BY id DESC LIMIT 1")
    .get();
  return row ? rowToPrediction(row) : null;
};

export const isStale = (store: Store, p: Prediction | null): boolean => {
  if (!p) return true;
  if (Date.now() - new Date(p.created_at).getTime() > TTL_MS) return true;
  if (p.timezone !== timezone) return true;
  // Данные изменились с момента генерации — прогноз устарел
  return p.hash !== dataHash(collectContext(store));
};

const inflight = new Map<string, Promise<Prediction>>();

export type PredictionJobInfo = {
  running: boolean;
  error: { message: string; status: number } | null;
};

type Job = PredictionJobInfo & { startedAt: number | null };
const jobs = new Map<string, Job>();

export const getPredictionJob = (store: Store): PredictionJobInfo => {
  const job = jobs.get(store.path);
  return job ? { running: job.running, error: job.error } : { running: false, error: null };
};

// Запускает генерацию в фоне, вне контекста HTTP-запроса.
// Клиент сразу получает 202, а работа продолжается даже после закрытия вкладки.
export const startPrediction = (store: Store): { started: boolean } => {
  const existing = jobs.get(store.path);
  if (existing?.running) return { started: false };

  const state: Job = { running: true, error: null, startedAt: Date.now() };
  jobs.set(store.path, state);

  // setTimeout — макрозадача: генерация больше не привязана к текущему запросу
  setTimeout(() => {
    generatePrediction(store)
      .then(() => {
        state.running = false;
        state.startedAt = null;
      })
      .catch((e) => {
        state.running = false;
        state.startedAt = null;
        state.error = {
          message: e instanceof AiError ? e.message : "Не удалось составить план",
          status: e instanceof AiError ? e.status : 500,
        };
      });
  }, 0);

  return { started: true };
};

export const generatePrediction = async (store: Store): Promise<Prediction> => {
  const pending = inflight.get(store.path);
  if (pending) return pending;

  const promise = doGenerate(store).finally(() => {
    inflight.delete(store.path);
  });
  inflight.set(store.path, promise);
  return promise;
};

const doGenerate = async (store: Store): Promise<Prediction> => {
  if (!predictionEnabled) throw new AiError("План недоступен: не задан ключ или модель", 403);
  const ctx = collectContext(store);
  if (ctx.sleepCount < 3)
    throw new AiError("Недостаточно данных: нужно хотя бы 3 записи сна", 422);

  const hash = dataHash(ctx);
  const last = getLastPrediction(store);
  const lastRow = store.db
    .query<any, []>("SELECT * FROM predictions ORDER BY id DESC LIMIT 1")
    .get();

  if (last && lastRow && lastRow.data_hash === hash && !isStale(store, last)) return last;

  // Защита от спама платными вызовами: не чаще раза в минуту
  const lastCreated = last ? new Date(last.created_at).getTime() : 0;
  if (Date.now() - lastCreated < MIN_INTERVAL_MS) return last!;

  const raw = await callModel(ctx);
  const { summary, play, days } = normalize(raw, ctx.stats.naps.avg_min || 40);
  const payload: Prediction = {
    summary,
    play,
    days,
    created_at: new Date().toISOString(),
    model: MODEL,
    timezone,
    hash,
  };
  store.db
    .query("INSERT INTO predictions (created_at, data_hash, payload) VALUES (?, ?, ?)")
    .run(
      payload.created_at,
      hash,
      JSON.stringify({ summary, play, days, model: MODEL, timezone })
    );
  // Храним только последние 20 прогнозов
  store.db
    .query("DELETE FROM predictions WHERE id NOT IN (SELECT id FROM predictions ORDER BY id DESC LIMIT 20)")
    .run();
  return payload;
};

export { AiError };
