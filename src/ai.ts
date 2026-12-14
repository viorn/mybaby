// ---------- План распорядка через LLM ----------
// Экран «План» доступен, только если заданы OPENAI_API_KEY и OPENAI_MODEL.
// Чистая логика (время, промпт, валидация) — в ai-core.ts; здесь сеть, кэш и планировщик.
import type { Store } from "./db";
import {
  AiError,
  buildContext,
  buildRetryMessages,
  buildUserPrompt,
  dataHash,
  extractContent,
  historyWindowStart,
  normalize,
  parseModelJson,
  RESPONSE_SCHEMA,
  SYSTEM_PROMPT,
  type PlanContext,
  type PredictedDay,
  type RawFeeding,
  type RawPoop,
  type RawSleep,
} from "./ai-core";

export { AiError } from "./ai-core";
export type { PredictedDay, PredictedEvent } from "./ai-core";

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
// Автообновление: дебаунс после последней записи и минимальный интервал между авто-генерациями
const AUTO_REFRESH_DELAY_MS = Math.max(
  0,
  Number(process.env.PREDICTION_AUTO_DELAY_MS) || 60_000
);
const AUTO_REFRESH_MIN_INTERVAL_MS = Math.max(
  0,
  Number(process.env.PREDICTION_AUTO_MIN_INTERVAL_MS) || 10 * 60_000
);
const PROMPT_VERSION = 6;
// Окно истории срезается раз в HISTORY_BUCKET_DAYS дней, а не ежедневно:
// иначе префикс промпта меняется каждые сутки и prefix-кэш модели теряется.
const HISTORY_BUCKET_DAYS = 7;

type Prediction = {
  summary: string;
  play: string[];
  days: PredictedDay[];
  created_at: string; // ISO UTC
  model: string;
  timezone: string;
  duration_ms?: number; // сколько заняла генерация (у старых планов нет)
  hash: string; // хэш исходных данных (не показывается в UI)
};

// ---------- контекст ----------

const loadContext = (store: Store): PlanContext => {
  const now = new Date();
  const from = historyWindowStart(now, HISTORY_DAYS, HISTORY_BUCKET_DAYS);
  const to = new Date(now.getTime() + 24 * 3600 * 1000);
  to.setHours(23, 59, 59, 999);

  const profile = store.getProfile();
  const active = store.getActive();

  const sleeps: RawSleep[] = store
    .listEntriesRange(from.toISOString(), to.toISOString())
    .map((e) => ({ started_at: e.started_at, ended_at: e.ended_at }));
  const feedings: RawFeeding[] = store
    .listFeedingsRange(from.toISOString(), to.toISOString())
    .map((f) => ({ at: f.at, amount_ml: f.amount_ml }));
  const poops: RawPoop[] = store
    .listPoopsRange(from.toISOString(), to.toISOString())
    .map((p) => ({ at: p.at }));

  return buildContext({
    sleeps,
    feedings,
    poops,
    active: active ? { started_at: active.started_at, ended_at: null } : null,
    profile: { birth_date: profile.birth_date, sex: profile.sex, notes: profile.notes },
    now,
  });
};

const hashOf = (ctx: PlanContext) =>
  dataHash(ctx, {
    version: PROMPT_VERSION,
    timezone,
    model: MODEL,
    historyDays: HISTORY_DAYS,
  });

// ---------- вызов модели ----------

const callModel = async (ctx: PlanContext): Promise<unknown> => {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), requestTimeoutMs);
  try {
    const messages = [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: buildUserPrompt(ctx, { timezone, forecastDays: FORECAST_DAYS }) },
    ];
    const send = (responseFormat: object, msgs: { role: string; content: string }[]) => {
      const body: Record<string, unknown> = {
        model: MODEL,
        messages: msgs,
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

    let res = await send({ type: "json_schema", json_schema: RESPONSE_SCHEMA }, messages);
    // Не все OpenAI-совместимые провайдеры умеют json_schema — пробуем json_object
    if (res.status === 400 || res.status === 422) {
      res = await send({ type: "json_object" }, messages);
    }

    const readContent = async (response: Response): Promise<string> => {
      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        // Не логируем тело целиком: там может быть чувствительный контекст
        console.error(`[prediction] LLM HTTP ${response.status}: ${detail.slice(0, 300)}`);
        if (response.status === 401 || response.status === 403)
          throw new AiError("OpenAI отклонил ключ или модель (401/403)", 502);
        if (response.status === 429) throw new AiError("Лимит запросов к OpenAI исчерпан (429)", 429);
        throw new AiError(`Ошибка OpenAI: HTTP ${response.status}`, 502);
      }
      return extractContent(await response.json());
    };

    const content = await readContent(res);
    try {
      return parseModelJson(content);
    } catch (e) {
      // Одна повторная попытка: показываем модели её ответ и ошибку.
      // Попутно это повторяет режим json_schema, если ранее сработал fallback.
      const error = e instanceof AiError ? e.message : "некорректный ответ";
      console.warn(`[prediction] ${error} — повтор с уточнением`);
      const retryRes = await send(
        { type: "json_schema", json_schema: RESPONSE_SCHEMA },
        buildRetryMessages(messages, content, error)
      );
      if (retryRes.status === 400 || retryRes.status === 422) {
        const fallback = await send(
          { type: "json_object" },
          buildRetryMessages(messages, content, error)
        );
        return parseModelJson(await readContent(fallback));
      }
      return parseModelJson(await readContent(retryRes));
    }
  } catch (e: any) {
    if (e instanceof AiError) throw e;
    if (e?.name === "AbortError")
      throw new AiError(`Модель не ответила за ${Math.round(requestTimeoutMs / 1000)} секунд`, 504);
    if (e instanceof SyntaxError) throw new AiError("Модель вернула невалидный JSON");
    console.error(`[prediction] сеть: ${e?.message ?? e}`);
    throw new AiError("Не удалось связаться с OpenAI");
  } finally {
    clearTimeout(timer);
  }
};

// ---------- кэш (отдельный для каждой базы пользователя) ----------

// ---------- автообновление плана ----------

const autoTimers = new Map<string, ReturnType<typeof setTimeout>>();
const lastAutoRefreshAt = new Map<string, number>();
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

// Для тестов: сбросить состояние планировщика в памяти
export const resetPredictionState = () => {
  for (const timer of autoTimers.values()) clearTimeout(timer);
  autoTimers.clear();
  lastAutoRefreshAt.clear();
  jobs.clear();
  inflight.clear();
};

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
  // Данные изменились с момента генерации — план устарел
  return p.hash !== hashOf(loadContext(store));
};

// Запускает генерацию в фоне, вне контекста HTTP-запроса.
// Клиент сразу получает 202, а работа продолжается даже после закрытия вкладки.
// force: игнорировать кэш по хэшу данных (план пересчитывается, даже если
// данные не менялись). Минимальный интервал между генерациями всё равно действует.
export const startPrediction = (store: Store, force = false): { started: boolean } => {
  const existing = jobs.get(store.path);
  if (existing?.running) return { started: false };

  const state: Job = { running: true, error: null, startedAt: Date.now() };
  jobs.set(store.path, state);

  // setTimeout — макрозадача: генерация больше не привязана к текущему запросу
  setTimeout(() => {
    generatePrediction(store, force)
      .then(() => {
        state.running = false;
        state.startedAt = null;
        // Если во время генерации пришли новые данные — запланируем догоняющее обновление
        schedulePredictionRefresh(store);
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

export const generatePrediction = async (store: Store, force = false): Promise<Prediction> => {
  const pending = inflight.get(store.path);
  if (pending) return pending;

  const promise = doGenerate(store, force).finally(() => {
    inflight.delete(store.path);
  });
  inflight.set(store.path, promise);
  return promise;
};

const scheduleAutoRefresh = (store: Store, delay: number) => {
  const key = store.path;
  const existing = autoTimers.get(key);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(() => {
    autoTimers.delete(key);
    runAutoRefresh(store);
  }, Math.max(0, delay));
  autoTimers.set(key, timer);
};

const runAutoRefresh = (store: Store) => {
  if (!predictionEnabled) return;

  const profile = store.getProfile();
  if (!profile.auto_refresh) return;

  const plan = getLastPrediction(store);
  if (!plan) return;

  const job = getPredictionJob(store);
  if (job.error) return; // авто-повторы после ошибки — только по новым данным/кнопке
  if (!isStale(store, plan)) return;

  if (job.running) {
    scheduleAutoRefresh(store, 15_000);
    return;
  }

  const last = lastAutoRefreshAt.get(store.path) ?? 0;
  const wait = AUTO_REFRESH_MIN_INTERVAL_MS - (Date.now() - last);
  if (wait > 0) {
    scheduleAutoRefresh(store, wait);
    return;
  }

  lastAutoRefreshAt.set(store.path, Date.now());
  startPrediction(store);
};

// Вызывается после любого изменения журнала/профиля
export const schedulePredictionRefresh = (store: Store) => {
  if (!predictionEnabled) return;
  const profile = store.getProfile();
  if (!profile.auto_refresh) return;

  const plan = getLastPrediction(store);
  if (!plan) return; // плана ещё нет — автоматически не генерируем
  if (getPredictionJob(store).error) return;
  if (!isStale(store, plan)) return;

  scheduleAutoRefresh(store, AUTO_REFRESH_DELAY_MS);
};

// Новые данные сбрасывают прошлую ошибку: даём автообновлению ещё шанс
export const markPredictionDataChanged = (store: Store) => {
  const job = jobs.get(store.path);
  if (job?.error) job.error = null;
  schedulePredictionRefresh(store);
};

const doGenerate = async (store: Store, force = false): Promise<Prediction> => {
  if (!predictionEnabled) throw new AiError("План недоступен: не задан ключ или модель", 403);
  const ctx = loadContext(store);
  if (ctx.sleepCount < 3)
    throw new AiError("Недостаточно данных: нужно хотя бы 3 записи сна", 422);

  const hash = hashOf(ctx);
  const last = getLastPrediction(store);
  const lastRow = store.db
    .query<any, []>("SELECT * FROM predictions ORDER BY id DESC LIMIT 1")
    .get();

  // Без force отдаём кэш, если данные не изменились и план ещё свежий
  if (last && lastRow && lastRow.data_hash === hash && !force && !isStale(store, last)) return last;

  // Защита от спама платными вызовами: не чаще раза в минуту
  const lastCreated = last ? new Date(last.created_at).getTime() : 0;
  if (Date.now() - lastCreated < MIN_INTERVAL_MS) return last!;

  const startedAt = Date.now();
  const raw = await callModel(ctx);
  const duration_ms = Date.now() - startedAt;
  const { summary, play, days } = normalize(raw, {
    defaultSleepMin: ctx.stats.naps.avg_min || 40,
    forecastDays: FORECAST_DAYS,
  });
  const payload: Prediction = {
    summary,
    play,
    days,
    created_at: new Date().toISOString(),
    model: MODEL,
    timezone,
    duration_ms,
    hash,
  };
  store.db
    .query("INSERT INTO predictions (created_at, data_hash, payload) VALUES (?, ?, ?)")
    .run(
      payload.created_at,
      hash,
      JSON.stringify({ summary, play, days, model: MODEL, timezone, duration_ms })
    );
  // Храним только последние 20 планов
  store.db
    .query("DELETE FROM predictions WHERE id NOT IN (SELECT id FROM predictions ORDER BY id DESC LIMIT 20)")
    .run();
  return payload;
};
