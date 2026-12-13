// ---------- Чистые функции плана (без сети и БД) ----------
// Здесь всё, что можно проверить юнит-тестами в изоляции: работа со временем,
// возраст, сбор контекста, промпт, валидация ответа модели, хэш и разбор ошибок.

// ---------- время ----------

export const pad = (n: number) => String(n).padStart(2, "0");

// ISO UTC -> «2026-12-12 22:30 +03:00» (однозначно, с offset)
export const fmtLocal = (iso: string | null): string | null => {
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

export const fmtOffset = (at: Date = new Date()): string => {
  const off = -at.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  const abs = Math.abs(off);
  return `UTC${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
};

export const localMidnight = (daysAgo: number, now: Date = new Date()): Date => {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - daysAgo);
  return d;
};

// Начало окна истории. Границу двигаем раз в `bucketDays` дней (по умолчанию
// неделя): каждый день сдвигать её — значит каждый день менять весь префикс
// промпта и терять prefix-кэш модели. За счёт запаса история длиннее ровно
// на остаток до границы bucket'а (до bucketDays-1 дней).
export const historyWindowStart = (
  now: Date = new Date(),
  historyDays = 14,
  bucketDays = 7
): Date => {
  // Номер локального календарного дня (не зависит от часового пояса)
  const dayNumber = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) / 86400000;
  const wanted = dayNumber - historyDays;
  const aligned = Math.floor(wanted / bucketDays) * bucketDays;
  const back = Math.min(historyDays + bucketDays - 1, Math.max(0, dayNumber - aligned));
  // localMidnight считает от «сегодня», поэтому сдвиг всегда в прошлое
  return localMidnight(back, now);
};

export const hm = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
export const dateKey = (d: Date) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

// «YYYY-MM-DDTHH:MM» (локальные часы) -> ISO UTC; null при неверном формате
export const localToIso = (s: unknown): string | null => {
  if (typeof s !== "string") return null;
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})$/);
  if (!m) return null;
  const [y, mo, d, h, min] = [m[1], m[2], m[3], m[4], m[5]].map(Number);
  if (h > 23 || min > 59 || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const date = new Date(y, mo - 1, d, h, min);
  if (
    date.getFullYear() !== y ||
    date.getMonth() !== mo - 1 ||
    date.getDate() !== d ||
    date.getHours() !== h ||
    date.getMinutes() !== min
  )
    return null;
  return date.toISOString();
};

// Возраст словами: «2 мес. 5 дн.»; для новорождённых — в днях
export const ageText = (birth: Date, now: Date = new Date()): string => {
  let months =
    (now.getFullYear() - birth.getFullYear()) * 12 + (now.getMonth() - birth.getMonth());
  let days = now.getDate() - birth.getDate();
  if (days < 0) {
    months -= 1;
    // «Недостающие» дни — сколько их прошло с того же числа прошлого месяца
    const daysInPrevMonth = new Date(now.getFullYear(), now.getMonth(), 0).getDate();
    const anchor = new Date(now.getFullYear(), now.getMonth() - 1, Math.min(now.getDate(), daysInPrevMonth));
    days = Math.round((now.getTime() - anchor.getTime()) / 86400000);
  }
  if (months < 1) {
    return `${Math.max(0, Math.floor((now.getTime() - birth.getTime()) / 86400000))} дн.`;
  }
  return `${months} мес. ${days} дн.`;
};

const hasOffset = (s: string) => /[zZ]$|[+-]\d{2}:?\d{2}$/.test(s.trim());

// ---------- данные для модели ----------

export type RawSleep = { started_at: string; ended_at: string | null };
export type RawFeeding = { at: string; amount_ml: number };
export type RawPoop = { at: string };

export type ProfileInput = {
  birth_date: string | null;
  sex: "boy" | "girl" | null;
  notes: string;
};

export type ChildInfo = {
  birth_date: string | null;
  age_text: string | null;
  age_days: number | null;
  sex: "boy" | "girl" | null;
  notes: string | null;
};

export type DayHistory = { date: string; sleep: string[]; feedings: string[]; poops: string[] };

export type PlanStats = {
  nights: { count: number; avg_min: number | null };
  naps: { count: number; avg_min: number | null };
  awake_window_avg_min: number | null;
  feedings: {
    count: number;
    avg_ml: number | null;
    avg_interval_min: number | null;
    per_day: number;
  };
  poops_per_day: number;
};

export type HistoryInput = {
  sleeps: RawSleep[];
  feedings: RawFeeding[];
  poops: RawPoop[];
  active: RawSleep | null;
  profile: ProfileInput;
  now: Date;
};

export type PlanContext = {
  now: string;
  todayDate: string; // локальная дата «сегодня» (YYYY-MM-DD)
  activeSleep: { start: string; elapsed_min: number } | null;
  child: ChildInfo;
  history: DayHistory[];
  stats: PlanStats;
  sleepCount: number;
  recordCount: number;
};

const avgOf = (arr: number[]): number | null =>
  arr.length ? Math.round(arr.reduce((a, b) => a + b, 0) / arr.length) : null;

export const childInfo = (profile: ProfileInput, now: Date): ChildInfo => {
  const birth = profile.birth_date ? new Date(`${profile.birth_date}T00:00:00`) : null;
  if (!birth || Number.isNaN(birth.getTime())) {
    return { birth_date: null, age_text: null, age_days: null, sex: profile.sex, notes: profile.notes || null };
  }
  return {
    birth_date: profile.birth_date,
    age_text: ageText(birth, now),
    age_days: Math.max(0, Math.floor((now.getTime() - birth.getTime()) / 86400000)),
    sex: profile.sex,
    notes: profile.notes || null,
  };
};

export const buildContext = (input: HistoryInput): PlanContext => {
  const { sleeps, feedings, poops, active, now } = input;

  // Компактная история по дням: экономит токены и время локальных моделей.
  // Времена — только «стенные» ЧЧ:ММ.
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

  // История всегда от старого к новому: стабильный порядок нужен и модели,
  // и prefix-кэшу (новые записи должны добавляться только в конец).
  for (const day of days.values()) {
    day.sleep.sort();
    day.feedings.sort();
    day.poops.sort();
  }
  const history = [...days.values()].sort((a, b) => a.date.localeCompare(b.date));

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

  const stats: PlanStats = {
    nights: { count: nights.length, avg_min: avgOf(nights) },
    naps: { count: naps.length, avg_min: avgOf(naps) },
    awake_window_avg_min: awakeCount ? Math.round(awakeSum / awakeCount) : null,
    feedings: {
      count: feedings.length,
      avg_ml: avgOf(feedings.map((f) => f.amount_ml)),
      avg_interval_min: feedGapCount ? Math.round(feedGapSum / feedGapCount) : null,
      per_day: history.length ? Number((feedings.length / history.length).toFixed(1)) : 0,
    },
    poops_per_day: history.length ? Number((poops.length / history.length).toFixed(1)) : 0,
  };

  return {
    now: fmtLocal(now.toISOString())!,
    todayDate: dateKey(now),
    activeSleep: active
      ? {
          start: fmtLocal(active.started_at)!,
          elapsed_min: Math.round((now.getTime() - new Date(active.started_at).getTime()) / 60000),
        }
      : null,
    child: childInfo(input.profile, now),
    history,
    stats,
    sleepCount: sleeps.length,
    recordCount: sleeps.length + feedings.length + poops.length,
  };
};

// ---------- хэш исходных данных ----------

export const dataHash = (
  ctx: PlanContext,
  meta: { version: number; timezone: string; model: string; historyDays: number }
): string => {
  const payload = JSON.stringify({
    v: meta.version,
    tz: meta.timezone,
    model: meta.model,
    days: meta.historyDays,
    child: ctx.child,
    history: ctx.history,
    stats: ctx.stats,
    // Не включаем elapsed_min: длительность активного сна меняется ежесекундно
    active: ctx.activeSleep ? ctx.activeSleep.start : null,
  });
  return new Bun.CryptoHasher("sha256").update(payload).digest("hex");
};

// ---------- промпт ----------

export const SYSTEM_PROMPT = `Ты — помощник родителей новорождённого и младенца. По журналу сна, кормлений и подгузников за прошедшие дни построй реалистичный ожидаемый распорядок на ближайшие дни.

Правила по времени (критично):
- Все времена в журнале УЖЕ в локальном часовом поясе семьи; смещение указано только в заголовке. Не пересчитывай пояса, не сдвигай часы.
- Формат истории: sleep — интервалы «ЧЧ:ММ-ЧЧ:ММ» («(+1)» — сон через полночь); feedings — «ЧЧ:ММ объём_мл»; poops — «ЧЧ:ММ». История идёт от старого дня к новому, а сегодняшний день вынесен в отдельный последний блок «Сегодня» — это самые свежие данные.
- В ответе НЕ используй Z, UTC и смещения. Времена — только локальные «стенные» часы в формате YYYY-MM-DDTHH:MM.
- Ночь — это 21:00–07:00. Если ребёнок спит ночью, не переноси этот сон в дневные часы.
- События указывай только внутри запрошенных дат и в хронологическом порядке. «Текущее локальное время» указано явно: строй прогноз от него и не пересчитывай его сам.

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
- Последняя самопроверка перед ответом: это валидный JSON без markdown и пояснений, даты — только из списка прогноза, все времена — локальные YYYY-MM-DDTHH:MM без Z и смещений, у каждого сна есть end позже start, у каждого кормления есть amount_ml, события идут по порядку, советы соответствуют возрасту ребёнка. Если что-то не сходится — исправь до отправки.
- Ответ — ТОЛЬКО JSON-объект без markdown и пояснений: {"summary": "...", "play": ["..."], "days": [{"date": "YYYY-MM-DD", "events": [{"type": "sleep|feeding|poop", "start": "YYYY-MM-DDTHH:MM", "end": "YYYY-MM-DDTHH:MM или null", "amount_ml": "число или null", "note": "строка или null"}], "tips": ["..."]}]}`;

export const buildUserPrompt = (
  ctx: PlanContext,
  opts: { timezone: string; forecastDays: number; now?: Date }
): string => {
  const now = opts.now ?? new Date();
  const dates = Array.from({ length: opts.forecastDays }, (_, i) => {
    const d = new Date(now);
    d.setDate(d.getDate() + i);
    return dateKey(d);
  });
  // Порядок важен для prefix-кэша модели: сначала то, что меняется редко
  // (профиль, прошлые дни), затем сегодняшний день — он растёт в течение дня,
  // но не ломает кэш прошлой истории. Совсем изменчивое — в самом конце.
  const past = ctx.history.filter((d) => d.date !== ctx.todayDate);
  const today = ctx.history.find((d) => d.date === ctx.todayDate) ?? {
    date: ctx.todayDate,
    sleep: [],
    feedings: [],
    poops: [],
  };
  return [
    `Часовой пояс семьи: ${opts.timezone} (${fmtOffset(now)}).`,
    `Даты прогноза: ${dates.join(", ")} (сегодня — ${dates[0]}).`,
    `Запрос: прогноз на ${opts.forecastDays} дня — дни ${dates.join(" и ")}.`,
    "",
    "История по дням (без сегодняшнего):",
    JSON.stringify({ days: past }, null, 0),
    "",
    `Агрегаты: ${JSON.stringify(ctx.stats)}`,
    `Ребёнок: ${JSON.stringify(ctx.child)}.`,
    `Сегодня (${ctx.todayDate}), записи с начала суток:`,
    JSON.stringify(today, null, 0),
    `Активный сон: ${ctx.activeSleep ? JSON.stringify(ctx.activeSleep) : "нет"}.`,
    `Текущее локальное время: ${ctx.now}.`,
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

export const RESPONSE_SCHEMA = {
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

// ---------- валидация ответа ----------

export type PredictedEvent = {
  type: "sleep" | "feeding" | "poop";
  start: string; // ISO UTC
  end: string | null;
  amount_ml: number | null;
  note: string;
};

export type PredictedDay = { date: string; events: PredictedEvent[]; tips: string[] };

export class AiError extends Error {
  status: number;
  constructor(message: string, status = 502) {
    super(message);
    this.status = status;
  }
}

export const normalize = (
  raw: any,
  opts: { defaultSleepMin: number; forecastDays: number; now?: Date }
): { summary: string; play: string[]; days: PredictedDay[] } => {
  const summary = typeof raw?.summary === "string" ? raw.summary.trim() : "";
  const play = (Array.isArray(raw?.play) ? raw.play : [])
    .filter((t: any) => typeof t === "string" && t.trim())
    .map((t: string) => t.trim().slice(0, 300))
    .slice(0, 6);
  const rawDays = Array.isArray(raw?.days) ? raw.days : [];
  if (rawDays.length === 0) throw new AiError("Модель не вернула ни одного дня");

  const nowTs = (opts.now ?? new Date()).getTime() - 12 * 3600 * 1000; // запас на «сегодня с утра»
  const limitTs = nowTs + (opts.forecastDays + 2) * 24 * 3600 * 1000;

  const days: PredictedDay[] = [];
  for (const rd of rawDays.slice(0, opts.forecastDays)) {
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
        if (!end) end = new Date(startTs + opts.defaultSleepMin * 60 * 1000).toISOString();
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
      tips: (Array.isArray(rd.tips) ? rd.tips : [])
        .filter((t: any) => typeof t === "string")
        .slice(0, 5),
    });
  }
  if (days.length === 0) throw new AiError("Модель вернула прогноз в неверном формате");
  if (!days.some((d) => d.events.length > 0))
    throw new AiError("Модель вернула прогноз без событий");
  return { summary, play, days };
};

// ---------- разбор ответа LLM ----------

// Сообщение ассистента: JSON в content, либо reasoning (для reasoning-моделей)
export const extractContent = (data: any): string => {
  const msg = data?.choices?.[0]?.message;
  const content = msg?.content;
  if (typeof content === "string" && content.trim()) return content;
  if (typeof content === "string") {
    const reasoning = msg?.reasoning;
    if (typeof reasoning === "string" && reasoning.trim()) return reasoning;
    throw new AiError("Модель вернула пустой ответ");
  }
  if (typeof msg?.reasoning === "string" && msg.reasoning.trim()) return msg.reasoning;
  throw new AiError("Модель вернула пустой ответ");
};

// Если модель вернула невалидный ответ — одна повторная попытка: ей показывают
// её же ответ и текст ошибки. Короткое сообщение, чтобы не раздувать промпт.
export const buildRetryMessages = (
  base: { role: string; content: string }[],
  previous: string,
  error: string
): { role: string; content: string }[] => [
  ...base,
  { role: "assistant", content: previous.slice(0, 4000) },
  {
    role: "user",
    content: `Предыдущий ответ не принят: ${error}. Верни только JSON-объект по схеме, без markdown и пояснений.`,
  },
];

export const parseModelJson = (content: string): unknown => {
  // некоторые модели оборачивают JSON в markdown-блок
  const cleaned = content
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/```$/, "")
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    throw new AiError("Модель вернула невалидный JSON");
  }
};
