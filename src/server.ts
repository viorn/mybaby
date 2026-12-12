import type { ServerWebSocket } from "bun";
import {
  createEntry,
  createFeeding,
  createPoop,
  deleteEntry,
  deleteFeeding,
  deletePoop,
  getActive,
  getEntry,
  getFeeding,
  getPoop,
  listEntries,
  listEntriesRange,
  listFeedings,
  listFeedingsRange,
  listPoops,
  listPoopsRange,
  startSleep,
  stopSleep,
  updateEntry,
  updateFeeding,
  updatePoop,
  type Entry,
  type Feeding,
  type Poop,
} from "./db";
import indexHtml from "../public/index.html" with { type: "file" };
import styleCss from "../public/style.css" with { type: "file" };
import appJs from "../public/app.js" with { type: "file" };
import {
  AiError,
  generatePrediction,
  getLastPrediction,
  isStale,
  predictionEnabled,
  predictionModel,
  requestTimeoutMs,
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

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });

// По умолчанию слушает все интерфейсы (0.0.0.0); переопределяется через HOST
// Открытые WebSocket-соединения + рассылка уведомлений об изменениях
const sockets = new Set<ServerWebSocket<unknown>>();

const broadcast = (msg: object) => {
  const data = JSON.stringify(msg);
  for (const ws of sockets) {
    try { ws.send(data); } catch { /* клиент отключился */ }
  }
};

const server = Bun.serve({
  port: PORT,
  hostname: process.env.HOST ?? "0.0.0.0",
  // Генерация прогноза может занимать десятки секунд — не обрываем запрос
  idleTimeout: Math.min(255, Math.max(30, Math.round(requestTimeoutMs / 1000) + 10)),
  // ---------- WebSocket: уведомления клиентов об изменениях ----------
  websocket: {
    open(ws) {
      sockets.add(ws);
    },
    close(ws) {
      sockets.delete(ws);
    },
    message() {},
  },
  async fetch(req, server) {
    const url = new URL(req.url);
    const { pathname } = url;

    if (pathname === "/ws") {
      if (server.upgrade(req)) return;
      return new Response("Upgrade failed", { status: 400 });
    }

    // ---------- API ----------
    if (pathname.startsWith("/api/")) {
      const body = req.method === "POST" || req.method === "PATCH" ? await req.json().catch(() => ({})) : {};

      if (pathname === "/api/active" && req.method === "GET") {
        return json(getActive() ?? null);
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
          return json({ error: "Предсказание недоступно: не заданы OPENAI_API_KEY и OPENAI_MODEL" }, 404);
        const prediction = getLastPrediction();
        return json({ prediction, stale: isStale(prediction) });
      }

      if (pathname === "/api/prediction" && req.method === "POST") {
        if (!predictionEnabled)
          return json({ error: "Предсказание недоступно: не заданы OPENAI_API_KEY и OPENAI_MODEL" }, 403);
        try {
          const prediction = await generatePrediction();
          return json({ prediction });
        } catch (e) {
          if (e instanceof AiError) return json({ error: e.message }, e.status);
          console.error("[prediction]", e);
          return json({ error: "Не удалось сгенерировать прогноз" }, 500);
        }
      }

      if (pathname === "/api/entries" && req.method === "GET") {
        const from = url.searchParams.get("from");
        const to = url.searchParams.get("to");
        if (from || to) return json(listEntriesRange(from ?? "0000-01-01", to ?? "9999-12-31"));
        return json(listEntries());
      }

      if (pathname === "/api/entries" && req.method === "POST") {
        // Ручное добавление записи: { started_at, ended_at?, note? }
        if (!body.started_at) return json({ error: "started_at is required" }, 400);
        const created = createEntry(body.started_at, body.ended_at ?? null, body.note ?? "");
        broadcast({ type: "changed" });
        return json(created, 201);
      }

      if (pathname === "/api/export" && req.method === "GET") {
        const from = url.searchParams.get("from"); // YYYY-MM-DD
        const to = url.searchParams.get("to"); // YYYY-MM-DD
        const format = url.searchParams.get("format") === "csv" ? "csv" : "json";

        // Границы по местному времени сервера (даты в журнале локальные)
        const fromIso = from ? new Date(`${from}T00:00:00`).toISOString() : "0000-01-01T00:00:00.000Z";
        const toIso = to ? new Date(`${to}T23:59:59.999`).toISOString() : "9999-12-31T23:59:59.999Z";

        const sleepRows = listEntriesRange(fromIso, toIso);
        const feedingRows = listFeedingsRange(fromIso, toIso);
        const poopRows = listPoopsRange(fromIso, toIso);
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
          createEntry(String(it.started_at), it.ended_at ? String(it.ended_at) : null, String(it.note ?? ""));
          importedEntries++;
        }
        for (const it of feedingsItems) {
          if (!it?.at) continue;
          createFeeding(String(it.at), Math.max(0, Math.round(Number(it.amount_ml) || 0)));
          importedFeedings++;
        }
        for (const it of poopsItems) {
          if (!it?.at) continue;
          createPoop(String(it.at), String(it.note ?? ""));
          importedPoops++;
        }
        broadcast({ type: "changed" });
        return json({ ok: true, importedEntries, importedFeedings, importedPoops });
      }

      // ---------- Питание ----------
      if (pathname === "/api/feedings" && req.method === "GET") {
        const from = url.searchParams.get("from");
        const to = url.searchParams.get("to");
        if (from || to) return json(listFeedingsRange(from ?? "0000-01-01", to ?? "9999-12-31"));
        return json(listFeedings());
      }

      if (pathname === "/api/feedings" && req.method === "POST") {
        if (!body.at) return json({ error: "at is required" }, 400);
        const amount = Math.max(0, Math.round(Number(body.amount_ml) || 0));
        const created = createFeeding(body.at, amount);
        broadcast({ type: "changed" });
        return json(created, 201);
      }

      const fm = pathname.match(/^\/api\/feedings\/(\d+)$/);
      if (fm && (req.method === "PATCH" || req.method === "DELETE")) {
        const fid = Number(fm[1]);
        if (!getFeeding(fid)) return json({ error: "Запись не найдена" }, 404);

        if (req.method === "DELETE") {
          const res = { ok: deleteFeeding(fid) };
          broadcast({ type: "changed" });
          return json(res);
        }

        if (!body.at) return json({ error: "at is required" }, 400);
        const amount = Math.max(0, Math.round(Number(body.amount_ml) || 0));
        const updated = updateFeeding(fid, body.at, amount);
        broadcast({ type: "changed" });
        return json(updated);
      }

      // ---------- Покаканья ----------
      if (pathname === "/api/poops" && req.method === "GET") {
        const from = url.searchParams.get("from");
        const to = url.searchParams.get("to");
        if (from || to) return json(listPoopsRange(from ?? "0000-01-01", to ?? "9999-12-31"));
        return json(listPoops());
      }

      if (pathname === "/api/poops" && req.method === "POST") {
        if (!body.at) return json({ error: "at is required" }, 400);
        const created = createPoop(body.at, body.note ?? "");
        broadcast({ type: "changed" });
        return json(created, 201);
      }

      const pm = pathname.match(/^\/api\/poops\/(\d+)$/);
      if (pm && (req.method === "PATCH" || req.method === "DELETE")) {
        const pid = Number(pm[1]);
        if (!getPoop(pid)) return json({ error: "Запись не найдена" }, 404);

        if (req.method === "DELETE") {
          const res = { ok: deletePoop(pid) };
          broadcast({ type: "changed" });
          return json(res);
        }

        // PATCH: { at, note }
        if (!body.at) return json({ error: "at is required" }, 400);
        const updated = updatePoop(pid, body.at, body.note ?? "");
        broadcast({ type: "changed" });
        return json(updated);
      }

      if (pathname === "/api/timer/start" && req.method === "POST") {
        const created = startSleep(new Date().toISOString(), body.note ?? "");
        if (!created) return json({ error: "Сон уже активен" }, 409);
        broadcast({ type: "changed" });
        return json(created, 201);
      }

      if (pathname === "/api/timer/stop" && req.method === "POST") {
        const updated = stopSleep(new Date().toISOString());
        if (!updated) return json({ error: "Нет активного сна" }, 409);
        broadcast({ type: "changed" });
        return json(updated);
      }

      let id: number;
      const m = pathname.match(/^\/api\/entries\/(\d+)$/);
      if (m && (req.method === "PATCH" || req.method === "DELETE")) {
        id = Number(m[1]);
        if (!getEntry(id)) return json({ error: "Запись не найдена" }, 404);

        if (req.method === "DELETE") {
          const res = { ok: deleteEntry(id) };
          broadcast({ type: "changed" });
          return json(res);
        }

        // PATCH: { started_at, ended_at|null, note }
        if (!body.started_at) return json({ error: "started_at is required" }, 400);
        const updated = updateEntry(id, body.started_at, body.ended_at ?? null, body.note ?? "");
        broadcast({ type: "changed" });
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
