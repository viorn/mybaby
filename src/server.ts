import type { ServerWebSocket } from "bun";
import { defaultDbPath, getStore, type Entry, type Feeding, type Poop, type Store } from "./db";
import { loadJwtSecret, loadUsers, type UserConfig, type UsersConfig } from "./config";
import {
  allowLoginAttempt,
  authCookie,
  clearAuthCookie,
  clearLoginFailures,
  getTokenFromRequest,
  isSecureRequest,
  noteLoginFailure,
  signToken,
  verifyPassword,
  verifyToken,
} from "./auth";
import indexHtml from "../public/index.html" with { type: "file" };
import styleCss from "../public/style.css" with { type: "file" };
import appJs from "../public/app.js" with { type: "file" };
import {
  getLastPrediction,
  getPredictionJob,
  isStale,
  markPredictionDataChanged,
  predictionEnabled,
  predictionModel,
  requestTimeoutMs,
  startPrediction,
  timezone,
} from "./ai";
import whiteNoiseMp3 from "../public/white_noise.mp3" with { type: "file" };
import wombMp3 from "../public/womb.mp3" with { type: "file" };
import manifestJson from "../public/manifest.webmanifest" with { type: "file" };
import swJs from "../public/sw.js" with { type: "file" };
import iconSvg from "../public/icons/icon.svg" with { type: "file" };
import icon192 from "../public/icons/icon-192.png" with { type: "file" };
import icon512 from "../public/icons/icon-512.png" with { type: "file" };
import iconMaskable512 from "../public/icons/icon-maskable-512.png" with { type: "file" };
import appleTouchIcon from "../public/icons/apple-touch-icon.png" with { type: "file" };

const PORT = Number(process.env.PORT ?? 3000);

// ---------- Пользователи / авторизация ----------
// users.json ищется в рабочей директории, затем в /etc/mybaby.
// Пока файла нет — приложение работает как раньше, без входа.
let usersConfig: UsersConfig;
try {
  usersConfig = loadUsers();
} catch (e) {
  // Битый/недоступный users.json не должен «выкидывать» всех из системы:
  // завершаться сочим кодом (≠1) — systemd не перезапускает сервис бесконечно.
  console.error(`[auth] ${(e as Error).message}`);
  console.error("[auth] вход отключён до исправления users.json");
  usersConfig = { enabled: false, file: null, users: [] };
}

const authEnabled = usersConfig.enabled;
let jwtSecret = "";
if (authEnabled) {
  try {
    jwtSecret = loadJwtSecret();
  } catch (e) {
    console.error(`[auth] не удалось создать секрет JWT: ${(e as Error).message}`);
    process.exit(1);
  }
}const usersByLogin = new Map<string, UserConfig>();
const storesByLogin = new Map<string, Store>();
let defaultStore: Store | null = null;

try {
  if (authEnabled) {
    for (const user of usersConfig.users) {
      usersByLogin.set(user.login, user);
      storesByLogin.set(user.login, getStore(user.dbPath));
    }
  } else {
    defaultStore = getStore(defaultDbPath);
  }
} catch (e) {
  console.error(`[auth] не удалось открыть базу: ${(e as Error).message}`);
  process.exit(1);
}

// Возвращает логин по валидному токену или null
const sessionLogin = (req: Request): string | null => {
  if (!authEnabled) return null;
  const token = getTokenFromRequest(req);
  if (!token) return null;
  const login = verifyToken(token, jwtSecret);
  return login && storesByLogin.has(login) ? login : null;
};

// Браузеры не умеют ставить заголовки в WebSocket. Поэтому при входе
// клиенту отдаётся короткоживущий одноразовый билет, который он добавляет
// в URL: ws://host/ws?ticket=... Билет живёт 2 минуты и используется один раз.
const WS_TICKETS = new Map<string, { login: string; expires: number }>();
const WS_TICKET_TTL_MS = 2 * 60 * 1000;

const issueWsTicket = (login: string): string => {
  const now = Date.now();
  for (const [key, value] of WS_TICKETS) if (value.expires <= now) WS_TICKETS.delete(key);
  const ticket = crypto.randomUUID();
  WS_TICKETS.set(ticket, { login, expires: now + WS_TICKET_TTL_MS });
  return ticket;
};

const consumeWsTicket = (ticket: string | null): string | null => {
  if (!ticket) return null;
  const entry = WS_TICKETS.get(ticket);
  WS_TICKETS.delete(ticket);
  if (!entry || entry.expires <= Date.now()) return null;
  return storesByLogin.has(entry.login) ? entry.login : null;
};

const wsLogin = (req: Request, url: URL): string | null =>
  sessionLogin(req) ?? consumeWsTicket(url.searchParams.get("ticket"));

// Статика: работает и из исходников, и из скомпилированного бинаря
// (в рантайме это пути к файлам, при компиляции — встроенные ресурсы)
const STATIC_FILES: Record<string, string> = {
  "/": indexHtml as unknown as string,
  "/index.html": indexHtml as unknown as string,
  "/style.css": styleCss as unknown as string,
  "/app.js": appJs as unknown as string,
  "/sw.js": swJs as unknown as string,
  "/manifest.webmanifest": manifestJson as unknown as string,
  "/icons/icon.svg": iconSvg as unknown as string,
  "/icons/icon-192.png": icon192 as unknown as string,
  "/icons/icon-512.png": icon512 as unknown as string,
  "/icons/icon-maskable-512.png": iconMaskable512 as unknown as string,
  "/icons/apple-touch-icon.png": appleTouchIcon as unknown as string,
};

// Bun угадывает тип по расширению не для всего, а манифесту в Chrome
// жизненно важен application/manifest+json
const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".mp3": "audio/mpeg",
};

const serveStatic = (pathname: string, path: string) => {
  const dot = pathname.lastIndexOf(".");
  const ext = dot === -1 ? ".html" : pathname.slice(dot).toLowerCase();
  const isImage = ext === ".png" || ext === ".svg" || ext === ".ico";
  return new Response(Bun.file(path), {
    headers: {
      "content-type": CONTENT_TYPES[ext] ?? "application/octet-stream",
      // html/js/css не кэшируем жёстко: после обновления бинаря
      // должна сразу открываться новая версия
      "cache-control": isImage ? "public, max-age=86400" : "no-cache",
    },
  });
};

// Звуки для плеера на главной
const MEDIA_FILES: Record<string, string> = {
  "/white_noise.mp3": whiteNoiseMp3 as unknown as string,
  "/womb.mp3": wombMp3 as unknown as string,
};

// Медиа отдаём отдельно — с поддержкой Range, иначе браузер
// не умеет перематывать и не зацикливает <audio loop>
const serveMedia = (req: Request, path: string, contentType: string) => {
  const file = Bun.file(path);
  const size = file.size;
  const headers = new Headers({
    "content-type": contentType,
    "accept-ranges": "bytes",
    "cache-control": "public, max-age=86400",
  });

  if (req.method === "HEAD") {
    headers.set("content-length", String(size));
    return new Response(null, { headers });
  }

  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get("range")?.trim() ?? "");
  if (!m) return new Response(file, { headers });

  // bytes=-N — последние N байт, bytes=N- — от N до конца
  const suffix = m[1] === "" && m[2] !== "";
  let start = suffix ? Math.max(0, size - Number(m[2])) : m[1] === "" ? 0 : Number(m[1]);
  let end = suffix ? size - 1 : m[2] === "" ? size - 1 : Number(m[2]);

  if (start >= size || start > end) {
    return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}` } });
  }
  end = Math.min(end, size - 1);

  headers.set("content-range", `bytes ${start}-${end}/${size}`);
  headers.set("content-length", String(end - start + 1));
  return new Response(file.slice(start, end + 1), { status: 206, headers });
};

const json = (data: unknown, status = 200, extraHeaders: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...extraHeaders },
  });

// Границы суток по местному времени сервера. Голые даты (YYYY-MM-DD)
// расширяем до полного ISO: в БД лежат метки с временем, и лексикографическое
// сравнение «2026-12-13T08:00» <= «2026-12-13» отсекает сам день.
const dayIso = (value: string, edge: "start" | "end"): string | null => {
  if (value.includes("T")) return value; // уже полный ISO — оставляем как есть
  const time = edge === "start" ? "00:00:00" : "23:59:59.999";
  const d = new Date(`${value}T${time}`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

// from/to из query-параметров → ISO-границы или ошибка для мусора
const dayRange = (
  from: string | null,
  to: string | null
): { fromIso: string; toIso: string } | { error: string } => {
  const fromIso = from === null ? "0000-01-01" : dayIso(from, "start");
  const toIso = to === null ? "9999-12-31" : dayIso(to, "end");
  if (fromIso === null || toIso === null) return { error: "Некорректный формат from/to" };
  return { fromIso, toIso };
};

// По умолчанию слушает все интерфейсы (0.0.0.0); переопределяется через HOST
// Открытые WebSocket-соединения + рассылка уведомлений об изменениях.
// В многопользовательском режиме уведомления получает только владелец базы.
const sockets = new Map<ServerWebSocket<{ login: string | null }>, string | null>();

const broadcast = (login: string | null, msg: object) => {
  const data = JSON.stringify(msg);
  for (const [ws, owner] of sockets) {
    if (authEnabled && owner !== login) continue;
    try { ws.send(data); } catch { /* клиент отключился */ }
  }
};

// Изменение данных: уведомляем клиентов и планируем автообновление плана
const notifyChange = (login: string | null, store: Store) => {
  broadcast(login, { type: "changed" });
  markPredictionDataChanged(store);
};

const server = Bun.serve<{ login: string | null }>({
  port: PORT,
  hostname: process.env.HOST ?? "0.0.0.0",
  // Генерация прогноза может занимать десятки секунд — не обрываем запрос
  idleTimeout: Math.min(255, Math.max(30, Math.round(requestTimeoutMs / 1000) + 10)),
  // ---------- WebSocket: уведомления клиентов об изменениях ----------
  websocket: {
    open(ws) {
      sockets.set(ws, ws.data.login);
    },
    close(ws) {
      sockets.delete(ws);
    },
    message() {},
  },
  async fetch(req, server) {
    const url = new URL(req.url);
    const { pathname } = url;
    const secure = isSecureRequest(req, url);

    if (pathname === "/ws") {
      const login = wsLogin(req, url);
      if (authEnabled && !login) return new Response("Unauthorized", { status: 401 });
      if (server.upgrade(req, { data: { login } })) return;
      return new Response("Upgrade failed", { status: 400 });
    }

    // ---------- API ----------
    if (pathname.startsWith("/api/")) {
      // ---------- Вход / выход (доступны без токена) ----------
      if (pathname === "/api/auth/status" && req.method === "GET") {
        const login = sessionLogin(req);
        return json({ enabled: authEnabled, authenticated: Boolean(login), login });
      }

      if (pathname === "/api/auth/login" && req.method === "POST") {
        if (!authEnabled) return json({ error: "Авторизация не настроена" }, 400);

        const body = await req.json().catch(() => ({}));
        const loginInput = typeof body.login === "string" ? body.login.trim() : "";
        const user = usersByLogin.get(loginInput);
        const ip = server.requestIP(req)?.address ?? "unknown";
        const key = `${ip}|${loginInput || "-"}`;

        if (!allowLoginAttempt(key))
          return json({ error: "Слишком много попыток входа. Попробуйте через минуту." }, 429);

        if (!user || !verifyPassword(body.password, user.password)) {
          noteLoginFailure(key);
          return json({ error: "Неверный логин или пароль" }, 401);
        }

        clearLoginFailures(key);
        const token = signToken(user.login, jwtSecret);
        // Токен передаётся в теле; клиент хранит его и шлёт в Authorization: Bearer.
        // Cookie оставляем для обратной совместимости и обычного доступа по IP.
        return json({ ok: true, login: user.login, token }, 200, {
          "set-cookie": authCookie(token, secure),
        });
      }

      if (pathname === "/api/auth/logout" && req.method === "POST") {
        return json({ ok: true }, 200, { "set-cookie": clearAuthCookie(secure) });
      }

      // Одноразовый билет для WebSocket (браузер не умеет заголовки в WS)
      if (pathname === "/api/auth/ws-ticket" && req.method === "POST") {
        const login = sessionLogin(req);
        if (authEnabled && !login) return json({ error: "Требуется вход" }, 401);
        if (!authEnabled) return json({ ok: true, ticket: null });
        return json({ ok: true, ticket: issueWsTicket(login!) });
      }

      // ---------- Дальше всё требует входа (если он включён) ----------
      const login = sessionLogin(req);
      if (authEnabled && !login) return json({ error: "Требуется вход" }, 401);
      const store = authEnabled ? storesByLogin.get(login!)! : defaultStore!;

      const body = req.method === "POST" || req.method === "PATCH" ? await req.json().catch(() => ({})) : {};

      if (pathname === "/api/active" && req.method === "GET") {
        return json(store.getActive() ?? null);
      }

      // ---------- Профиль малыша (для персональных советов) ----------
      if (pathname === "/api/profile" && req.method === "GET") {
        return json(store.getProfile());
      }

      if (pathname === "/api/profile" && req.method === "PATCH") {
        const current = store.getProfile();

        const rawBirth =
          body.birth_date === undefined ? current.birth_date : body.birth_date;
        const birth =
          rawBirth === null || rawBirth === undefined || rawBirth === ""
            ? null
            : String(rawBirth).trim();

        if (birth) {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(birth))
            return json({ error: "Дата рождения должна быть в формате YYYY-MM-DD" }, 400);
          const [y, m, d] = birth.split("-").map(Number);
          const date = new Date(y, m - 1, d);
          if (
            Number.isNaN(date.getTime()) ||
            date.getFullYear() !== y ||
            date.getMonth() !== m - 1 ||
            date.getDate() !== d ||
            y < 2000 ||
            date.getTime() > Date.now()
          )
            return json({ error: "Некорректная дата рождения" }, 400);
        }

        const rawSex = body.sex === undefined ? current.sex : body.sex;
        const sex =
          rawSex === null || rawSex === undefined || rawSex === "" ? null : String(rawSex);
        if (sex !== null && sex !== "boy" && sex !== "girl")
          return json({ error: "Пол должен быть boy или girl" }, 400);

        const notes =
          body.notes === undefined
            ? current.notes
            : typeof body.notes === "string"
              ? body.notes.trim().slice(0, 500)
              : "";

        const autoRefresh =
          body.auto_refresh === undefined ? current.auto_refresh : Boolean(body.auto_refresh);

        const profile = store.setProfile(
          birth,
          sex as "boy" | "girl" | null,
          notes,
          autoRefresh
        );
        notifyChange(login, store);
        return json(profile);
      }

      // ---------- Предсказание (доступно только при заданных ключе и модели) ----------
      if (pathname === "/api/prediction/status" && req.method === "GET") {
        return json({
          enabled: predictionEnabled,
          model: predictionEnabled ? predictionModel : null,
          timezone,
        });
      }

      if (pathname === "/api/prediction" && req.method === "GET") {
        if (!predictionEnabled)
          return json({ error: "План недоступен: не заданы OPENAI_API_KEY и OPENAI_MODEL" }, 404);
        const prediction = getLastPrediction(store);
        const job = getPredictionJob(store);
        return json({
          prediction,
          stale: isStale(store, prediction),
          generating: job.running,
          error: job.error,
        });
      }

      if (pathname === "/api/prediction" && req.method === "POST") {
        if (!predictionEnabled)
          return json({ error: "План недоступен: не заданы OPENAI_API_KEY и OPENAI_MODEL" }, 403);
        // force: пересчитать план, даже если данные не менялись
        const force = body?.force === true;
        // Свежий кэш отдаём сразу (без force)
        const cached = getLastPrediction(store);
        if (cached && !force && !isStale(store, cached)) return json({ prediction: cached });
        // Иначе запускаем фоновую генерацию и сразу отвечаем клиенту
        startPrediction(store, force);
        return json({ status: "generating", generating: true }, 202);
      }

      if (pathname === "/api/entries" && req.method === "GET") {
        const from = url.searchParams.get("from");
        const to = url.searchParams.get("to");
        if (from || to) {
          const range = dayRange(from, to);
          if ("error" in range) return json({ error: range.error }, 400);
          return json(store.listEntriesRange(range.fromIso, range.toIso));
        }
        return json(store.listEntries());
      }

      if (pathname === "/api/entries" && req.method === "POST") {
        // Ручное добавление записи: { started_at, ended_at?, note? }
        if (!body.started_at) return json({ error: "started_at is required" }, 400);
        const created = store.createEntry(body.started_at, body.ended_at ?? null, body.note ?? "");
        notifyChange(login, store);
        return json(created, 201);
      }

      if (pathname === "/api/export" && req.method === "GET") {
        const from = url.searchParams.get("from"); // YYYY-MM-DD
        const to = url.searchParams.get("to"); // YYYY-MM-DD
        const format = url.searchParams.get("format") === "csv" ? "csv" : "json";

        // Границы по местному времени сервера (даты в журнале локальные)
        const fromIso = from ? new Date(`${from}T00:00:00`).toISOString() : "0000-01-01T00:00:00.000Z";
        const toIso = to ? new Date(`${to}T23:59:59.999`).toISOString() : "9999-12-31T23:59:59.999Z";

        const sleepRows = store.listEntriesRange(fromIso, toIso);
        const feedingRows = store.listFeedingsRange(fromIso, toIso);
        const poopRows = store.listPoopsRange(fromIso, toIso);
        const suffix = from || to ? `-${from ?? "start"}_${to ?? "end"}` : "-all";

        if (format === "json") {
          const payload = { entries: sleepRows, feedings: feedingRows, poops: poopRows };
          return new Response(JSON.stringify(payload, null, 2), {
            headers: {
              "content-type": "application/json; charset=utf-8",
              "content-disposition": `attachment; filename="mybaby${suffix}.json"`,
            },
          });
        }

        const csv = `${toCsv(sleepRows)}\n\n${toFeedingsCsv(feedingRows)}\n\n${toPoopsCsv(poopRows)}`;
        return new Response(`\uFEFF${csv}`, {
          headers: {
            "content-type": "text/csv; charset=utf-8",
            "content-disposition": `attachment; filename="mybaby${suffix}.csv"`,
          },
        });
      }

      // ---------- Импорт ----------
      if (pathname === "/api/import" && req.method === "POST") {
        // Форматы: массив записей (+type=entries|feedings|poops) или объект {entries, feedings, poops}
        const rawType = url.searchParams.get("type");
        const type = rawType === "feedings" || rawType === "poops" ? rawType : "entries";
        let entriesItems: any[] = [];
        let feedingsItems: any[] = [];
        let poopsItems: any[] = [];

        if (Array.isArray(body)) {
          if (type === "entries") entriesItems = body;
          else if (type === "feedings") feedingsItems = body;
          else poopsItems = body;
        } else if (Array.isArray(body?.items)) {
          if (type === "entries") entriesItems = body.items;
          else if (type === "feedings") feedingsItems = body.items;
          else poopsItems = body.items;
        } else if (Array.isArray(body?.entries) || Array.isArray(body?.feedings) || Array.isArray(body?.poops)) {
          entriesItems = Array.isArray(body.entries) ? body.entries : [];
          feedingsItems = Array.isArray(body.feedings) ? body.feedings : [];
          poopsItems = Array.isArray(body.poops) ? body.poops : [];
        } else {
          return json({ error: "Ожидается массив записей или объект {entries, feedings, poops}" }, 400);
        }

        let importedEntries = 0;
        let importedFeedings = 0;
        let importedPoops = 0;
        for (const it of entriesItems) {
          if (!it?.started_at) continue;
          store.createEntry(String(it.started_at), it.ended_at ? String(it.ended_at) : null, String(it.note ?? ""));
          importedEntries++;
        }
        for (const it of feedingsItems) {
          if (!it?.at) continue;
          store.createFeeding(String(it.at), Math.max(0, Math.round(Number(it.amount_ml) || 0)));
          importedFeedings++;
        }
        for (const it of poopsItems) {
          if (!it?.at) continue;
          store.createPoop(String(it.at), String(it.note ?? ""));
          importedPoops++;
        }
        notifyChange(login, store);
        return json({ ok: true, importedEntries, importedFeedings, importedPoops });
      }

      // ---------- Питание ----------
      if (pathname === "/api/feedings" && req.method === "GET") {
        const from = url.searchParams.get("from");
        const to = url.searchParams.get("to");
        if (from || to) {
          const range = dayRange(from, to);
          if ("error" in range) return json({ error: range.error }, 400);
          return json(store.listFeedingsRange(range.fromIso, range.toIso));
        }
        return json(store.listFeedings());
      }

      if (pathname === "/api/feedings" && req.method === "POST") {
        if (!body.at) return json({ error: "at is required" }, 400);
        const amount = Math.max(0, Math.round(Number(body.amount_ml) || 0));
        const created = store.createFeeding(body.at, amount);
        notifyChange(login, store);
        return json(created, 201);
      }

      const fm = pathname.match(/^\/api\/feedings\/(\d+)$/);
      if (fm && (req.method === "PATCH" || req.method === "DELETE")) {
        const fid = Number(fm[1]);
        if (!store.getFeeding(fid)) return json({ error: "Запись не найдена" }, 404);

        if (req.method === "DELETE") {
          const res = { ok: store.deleteFeeding(fid) };
          notifyChange(login, store);
          return json(res);
        }

        if (!body.at) return json({ error: "at is required" }, 400);
        const amount = Math.max(0, Math.round(Number(body.amount_ml) || 0));
        const updated = store.updateFeeding(fid, body.at, amount);
        notifyChange(login, store);
        return json(updated);
      }

      // ---------- Покаканья ----------
      if (pathname === "/api/poops" && req.method === "GET") {
        const from = url.searchParams.get("from");
        const to = url.searchParams.get("to");
        if (from || to) {
          const range = dayRange(from, to);
          if ("error" in range) return json({ error: range.error }, 400);
          return json(store.listPoopsRange(range.fromIso, range.toIso));
        }
        return json(store.listPoops());
      }

      if (pathname === "/api/poops" && req.method === "POST") {
        if (!body.at) return json({ error: "at is required" }, 400);
        const created = store.createPoop(body.at, body.note ?? "");
        notifyChange(login, store);
        return json(created, 201);
      }

      const pm = pathname.match(/^\/api\/poops\/(\d+)$/);
      if (pm && (req.method === "PATCH" || req.method === "DELETE")) {
        const pid = Number(pm[1]);
        if (!store.getPoop(pid)) return json({ error: "Запись не найдена" }, 404);

        if (req.method === "DELETE") {
          const res = { ok: store.deletePoop(pid) };
          notifyChange(login, store);
          return json(res);
        }

        // PATCH: { at, note }
        if (!body.at) return json({ error: "at is required" }, 400);
        const updated = store.updatePoop(pid, body.at, body.note ?? "");
        notifyChange(login, store);
        return json(updated);
      }

      if (pathname === "/api/timer/start" && req.method === "POST") {
        const created = store.startSleep(new Date().toISOString(), body.note ?? "");
        if (!created) return json({ error: "Сон уже активен" }, 409);
        notifyChange(login, store);
        return json(created, 201);
      }

      if (pathname === "/api/timer/stop" && req.method === "POST") {
        const updated = store.stopSleep(new Date().toISOString());
        if (!updated) return json({ error: "Нет активного сна" }, 409);
        notifyChange(login, store);
        return json(updated);
      }

      let id: number;
      const m = pathname.match(/^\/api\/entries\/(\d+)$/);
      if (m && (req.method === "PATCH" || req.method === "DELETE")) {
        id = Number(m[1]);
        if (!store.getEntry(id)) return json({ error: "Запись не найдена" }, 404);

        if (req.method === "DELETE") {
          const res = { ok: store.deleteEntry(id) };
          notifyChange(login, store);
          return json(res);
        }

        // PATCH: { started_at, ended_at|null, note }
        if (!body.started_at) return json({ error: "started_at is required" }, 400);
        const updated = store.updateEntry(id, body.started_at, body.ended_at ?? null, body.note ?? "");
        notifyChange(login, store);
        return json(updated);
      }

      return json({ error: "Not found" }, 404);
    }

    // ---------- Медиа ----------
    const media = MEDIA_FILES[pathname];
    if (media) return serveMedia(req, media, "audio/mpeg");

    // ---------- Статика ----------
    const asset = STATIC_FILES[pathname];
    if (asset) return serveStatic(pathname, asset);

    return new Response("Not found", { status: 404 });
  },
});

// ---------- CSV ----------
const pad = (n: number) => String(n).padStart(2, "0");

const localDateTime = (iso: string | null) => {
  if (!iso) return "";
  const d = new Date(iso);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

const durationMinutes = (e: Entry) => {
  const end = e.ended_at ? new Date(e.ended_at).getTime() : Date.now();
  return Math.round((end - new Date(e.started_at).getTime()) / 60000);
};

const csvCell = (v: string | number) => {
  const s = String(v);
  return /[";\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

const toFeedingsCsv = (rows: Feeding[]) => {
  const head = ["id", "date", "time", "amount_ml"];
  const lines = rows.map((f) => {
    const d = new Date(f.at);
    const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    return [
      f.id,
      date,
      localDateTime(f.at).slice(11),
      f.amount_ml,
    ]
      .map(csvCell)
      .join(";");
  });
  return ["КОРМЛЕНИЕ", head.join(";"), ...lines].join("\n");
};

const toPoopsCsv = (rows: Poop[]) => {
  const head = ["id", "date", "time", "note"];
  const lines = rows.map((p) => {
    const d = new Date(p.at);
    const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    return [
      p.id,
      date,
      localDateTime(p.at).slice(11),
      p.note,
    ]
      .map(csvCell)
      .join(";");
  });
  return ["ТУАЛЕТ", head.join(";"), ...lines].join("\n");
};

const toCsv = (rows: Entry[]) => {
  const head = ["id", "date", "start", "end", "duration_min", "note"];
  const lines = rows.map((e) => {
    const d = new Date(e.started_at);
    const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    return [
      e.id,
      date,
      localDateTime(e.started_at).slice(11),
      e.ended_at ? localDateTime(e.ended_at).slice(11) : "",
      durationMinutes(e),
      e.note,
    ]
      .map(csvCell)
      .join(";");
  });
  return ["СОН", head.join(";"), ...lines].join("\n");
};

console.log(`👶 Baby sleep tracker → http://localhost:${server.port}`);
if (authEnabled) {
  console.log(
    `🔐 Авторизация: ${usersConfig.file} (${usersConfig.users.length} польз.), базы: ` +
      usersConfig.users.map((u) => `${u.login} → ${u.dbPath}`).join(", ")
  );
} else {
  console.log(`   База: ${defaultDbPath} (авторизация выключена)`);
}
