// ---------- helpers ----------
const $ = (id) => document.getElementById(id);

// Токен сессии хранится в sessionStorage:
// через фильтрующие прокси/шлюзы cookie часто режется, а заголовок Authorization проходит.
const TOKEN_KEY = "mybaby:token";
const getToken = () => {
  try {
    return sessionStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
};
const setToken = (token) => {
  try {
    if (token) sessionStorage.setItem(TOKEN_KEY, token);
    else sessionStorage.removeItem(TOKEN_KEY);
  } catch {
    /* приватный режим — работаем на cookie */
  }
};

const api = async (path, opts = {}) => {
  const { authOptional = false, ...fetchOpts } = opts;
  const headers = { "content-type": "application/json", ...(fetchOpts.headers ?? {}) };
  const token = getToken();
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(path, { ...fetchOpts, headers });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));

    if (res.status === 401 && authEnabled && !authOptional) {
      setToken(null);
      if (typeof handleSessionExpired === "function") {
        // Сессия истекла или сервер перезапустился: показываем форму входа
        // без перезагрузки страницы (иначе 401 → reload → 401 может петлёй).
        handleSessionExpired(data.error || "Сессия истекла, войдите снова");
      } else {
        location.reload();
      }
    } else if (res.status === 403) {
      // Доступ запрещён: чаще всего нет сессии или нет прав у пользователя
      console.warn(`[api] 403 на ${path}: ${data.error || "доступ запрещён"}`);
    }

    // status нужен для тихой обработки конфликтов (409) между клиентами
    throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status });
  }
  return res.status === 204 ? null : res.json();
};

const pad = (n) => String(n).padStart(2, "0");

// ISO UTC -> значение для datetime-local
const toLocalInput = (iso) => {
  const d = new Date(iso);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

// значение datetime-local -> ISO UTC
const fromLocalInput = (value) => new Date(value).toISOString();

const fmtDuration = (ms) => {
  const min = Math.max(0, Math.round(ms / 60000));
  const h = Math.floor(min / 60);
  return h > 0 ? `${h} ч ${pad(min % 60)} мин` : `${min} мин`;
};

const fmtClock = (ms) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  return `${pad(h)}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
};

const dayName = (date) =>
  date.toLocaleDateString("ru-RU", { weekday: "long", day: "numeric", month: "long" });

// ---------- state ----------
let entries = [];
let active = null;
let editingId = null;
let tickTimer = null;

// «Обзор дня» за выбранные сутки: если сутки в прошлом и их нет в последних
// записях — грузим диапазон с сервера, а не фильтруем усечённый список
let overviewDate = "";
let overviewEntries = [];
let overviewFeedings = [];
let overviewPoops = [];

// «Неделя»: полная выборка за диапазон (без лимита), грузится при открытии вкладки
let weekRangeEntries = [];
let weekRangeFeedings = [];
let weekRangePoops = [];
let weekRangeLoaded = false;

const todayStr = () => toLocalInput(new Date().toISOString()).slice(0, 10);

const fmtDay = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

const dayData = () =>
  overviewDate
    ? { entries: overviewEntries, feedings: overviewFeedings, poops: overviewPoops }
    : { entries, feedings, poops };

const loadDayOverview = async (dateStr) => {
  const q = (p) => `/api/${p}?from=${encodeURIComponent(dateStr)}&to=${encodeURIComponent(dateStr)}`;
  const [e, f, p] = await Promise.all([api(q("entries")), api(q("feedings")), api(q("poops"))]);
  overviewEntries = e ?? [];
  overviewFeedings = f ?? [];
  overviewPoops = p ?? [];
};

const loadWeekRange = async (offset) => {
  const ws = startOfWeek(offset);
  const we = new Date(ws);
  we.setDate(we.getDate() + 7);
  const from = new Date(ws);
  from.setDate(from.getDate() - 1); // +1 сутки — поймать ночной сон через полночь
  const to = new Date(we.getTime() - DAY_MS); // we — понедельник 00:00, «до» = воскресенье
  const q = (p) => `/api/${p}?from=${fmtDay(from)}&to=${fmtDay(to)}`;
  const [e, f, p] = await Promise.all([api(q("entries")), api(q("feedings")), api(q("poops"))]);
  weekRangeEntries = e ?? [];
  weekRangeFeedings = f ?? [];
  weekRangePoops = p ?? [];
  weekRangeLoaded = true;
};

// ---------- timer ----------
const lastEndedAt = () => entries.find((e) => e.ended_at)?.ended_at;

const renderTimer = () => {
  const pairs = [
    { status: $("timer-status"), elapsed: $("timer-elapsed"), btn: $("timer-btn") },
    { status: $("home-status"), elapsed: $("home-elapsed"), btn: $("home-sleep-btn") },
  ];

  for (const { status, elapsed, btn } of pairs) {
    if (active) {
      const started = new Date(active.started_at);
      status.textContent = `😴 Спит с ${started.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })}`;
      status.classList.add("active");
      status.title = "Нажмите, чтобы изменить время старта";
      elapsed.classList.remove("hidden", "awake");
      elapsed.textContent = fmtClock(Date.now() - started);
      btn.textContent = "Разбудить";
      btn.classList.add("stop");
    } else {
      status.textContent = "🙂 Не спит";
      status.classList.remove("active");
      status.removeAttribute("title");
      btn.textContent = "Начать сон";
      btn.classList.remove("stop");
      const lastEnded = lastEndedAt();
      if (lastEnded) {
        elapsed.classList.remove("hidden");
        elapsed.classList.add("awake");
        elapsed.textContent = fmtClock(Date.now() - new Date(lastEnded).getTime());
      } else {
        elapsed.classList.add("hidden");
      }
    }
  }

  for (const id of ["timer-note-wrap", "home-note-wrap"]) {
    $(id).classList.toggle("hidden", !!active);
  }
};

const tick = () => {
  refreshOpenFormTimes();
  const now = Date.now();
  if (active) {
    const ms = fmtClock(now - new Date(active.started_at));
    $("timer-elapsed").textContent = ms;
    $("home-elapsed").textContent = ms;
  } else {
    const lastEnded = lastEndedAt();
    if (lastEnded) {
      const ms = fmtClock(now - new Date(lastEnded).getTime());
      for (const id of ["timer-elapsed", "home-elapsed"]) {
        const el = $(id);
        el.textContent = ms;
        el.classList.add("awake");
      }
    }
  }
  renderLastSleep();
  renderFeedingElapsed();
};

// Абсолютное время окончания последнего сна
const renderLastSleep = () => {
  let text = null;
  const lastEnded = lastEndedAt();
  if (!active && lastEnded) {
    const ended = new Date(lastEnded);
    const now = new Date();
    const timeStr = ended.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
    text =
      ended.toDateString() === now.toDateString()
        ? `Последний сон закончился в ${timeStr}`
        : `Последний сон закончился ${timeStr} ${ended.toLocaleDateString("ru-RU", { day: "numeric", month: "short" })}`;
  }
  for (const id of ["last-sleep", "home-last"]) {
    const el = $(id);
    el.classList.toggle("hidden", !text);
    if (text) el.textContent = text;
  }
};

let sleepBusy = false;

const toggleSleep = async () => {
  if (sleepBusy) return; // защита от двойного клика и гонки между устройствами
  sleepBusy = true;
  for (const id of ["timer-btn", "home-sleep-btn"]) $(id).disabled = true;
  try {
    if (active) {
      await api("/api/timer/stop", { method: "POST" });
    } else {
      const note = $("home-note").value.trim() || $("timer-note").value.trim();
      await api("/api/timer/start", { method: "POST", body: JSON.stringify({ note }) });
      $("home-note").value = "";
      $("timer-note").value = "";
    }
    await refresh();
  } catch (e) {
    // 409: другой клиент уже переключил состояние — просто синхронизируемся
    if (e.status === 409) await refresh();
    else alert(e.message);
  } finally {
    sleepBusy = false;
    for (const id of ["timer-btn", "home-sleep-btn"]) $(id).disabled = false;
  }
};

$("timer-btn").addEventListener("click", toggleSleep);
$("home-sleep-btn").addEventListener("click", toggleSleep);

// Клик по статусу активного сна — правка времени старта (диалог редактирования)
for (const id of ["timer-status", "home-status"]) {
  $(id).addEventListener("click", () => {
    if (active) openEdit(active);
  });
}

// Сон по календарным суткам: пересечение интервалов сна с каждым днём.
// Ночной сон через полночь делится между сутками; активный сон считается до «сейчас».
const sleepMsByDay = (fromTs = -Infinity, toTs = Infinity, list = entries) => {
  const totals = new Map();
  for (const e of list) {
    let s = Math.max(new Date(e.started_at).getTime(), fromTs);
    const en = Math.min(e.ended_at ? new Date(e.ended_at).getTime() : Date.now(), toTs);
    if (s >= en) continue;
    while (s < en) {
      const d = new Date(s);
      const dayEnd = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
      const seg = Math.min(en, dayEnd) - s;
      const key = d.toDateString();
      totals.set(key, (totals.get(key) || 0) + seg);
      s = dayEnd;
    }
  }
  return totals;
};

// ---------- journal ----------
const renderJournal = () => {
  const list = $("journal");
  list.innerHTML = "";

  if (entries.length === 0) {
    list.innerHTML = '<li class="empty">Пока нет записей</li>';
    return;
  }

  // Итог сна за каждый день (ночной сон через полночь делится между днями)
  const dayTotals = sleepMsByDay();

  let lastDay = null;
  for (const e of entries) {
    const start = new Date(e.started_at);
    const dayKey = start.toDateString();

    if (dayKey !== lastDay) {
      lastDay = dayKey;
      const li = document.createElement("li");
      li.className = "day-label";
      li.innerHTML =
        `${escapeHtml(dayName(start))} ` +
        `<span class="feeding-day-total">(${fmtDuration(dayTotals.get(dayKey) || 0)})</span>`;
      list.appendChild(li);
    }

    const li = document.createElement("li");
    li.className = "entry" + (e.ended_at ? "" : " active");
    li.innerHTML = `
      <div class="entry-main">
        <div class="entry-time">
          ${start.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })}
          ${e.ended_at ? " – " + new Date(e.ended_at).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" }) : " – …"}
        </div>
        ${e.note ? `<div class="entry-note">${escapeHtml(e.note)}</div>` : ""}
      </div>
      <div class="entry-duration">${fmtDuration((e.ended_at ? new Date(e.ended_at) : Date.now()) - start)}</div>
    `;
    li.addEventListener("click", () => openEdit(e));
    list.appendChild(li);
  }
};

const HTML_ESCAPES = {
  "\u0026": "\u0026amp;",
  "\u003C": "\u0026lt;",
  "\u003E": "\u0026gt;",
  '"': "\u0026quot;",
  "'": "\u0026#39;",
};

const escapeHtml = (s) => s.replace(/[\u0026<>"']/g, (c) => HTML_ESCAPES[c]);

// ---------- вкладки ----------
const TABS = ["home", "sleep", "feeding", "week", "toilet", "prediction"];
const TAB_STORAGE_KEY = "mybaby:tab";

const readSavedTab = () => {
  try {
    const saved = localStorage.getItem(TAB_STORAGE_KEY);
    if (saved && TABS.includes(saved)) return saved;
  } catch {
    /* localStorage может быть недоступен */
  }
  return null;
};

// Только переключает видимость вкладок и активные кнопки, без побочных
// эффектов и сетевых запросов. Нужна для мгновенного восстановления
// вкладки при загрузке страницы (см. ниже).
const setTabVisible = (name) => {
  if (!TABS.includes(name)) name = "home";
  document.querySelectorAll(".tab-btn[data-tab]").forEach((b) =>
    b.classList.toggle("active", b.dataset.tab === name)
  );
  document.querySelectorAll(".more-item").forEach((b) =>
    b.classList.toggle("active", b.dataset.tab === name)
  );
  for (const tab of TABS) {
    $(`tab-${tab}`).classList.toggle("hidden", tab !== name);
  }
  return name;
};

const showTab = (name, persist = true) => {
  name = setTabVisible(name);
  if (persist) {
    try {
      localStorage.setItem(TAB_STORAGE_KEY, name);
    } catch {
      /* не критично */
    }
  }
  if (name === "prediction") loadPrediction();
  closeMoreMenu();
  if (name === "week") loadWeekRange(weekOffset).then(renderWeek);
};

// ---------- выпадающее меню «Ещё» ----------
const moreBtn = $("more-btn");
const moreMenu = $("more-menu");

const closeMoreMenu = () => {
  moreMenu.classList.add("hidden");
  moreBtn.setAttribute("aria-expanded", "false");
};

const toggleMoreMenu = () => {
  const open = moreMenu.classList.toggle("hidden") === false;
  moreBtn.setAttribute("aria-expanded", String(open));
};

moreBtn.addEventListener("click", toggleMoreMenu);

// Клик вне меню закрывает его
document.addEventListener("click", (ev) => {
  if (!moreBtn.contains(ev.target) && !moreMenu.contains(ev.target)) closeMoreMenu();
});
document.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape") closeMoreMenu();
});

document.querySelectorAll(".tab-btn[data-tab]").forEach((b) =>
  b.addEventListener("click", () => showTab(b.dataset.tab))
);
document.querySelectorAll(".more-item").forEach((b) =>
  b.addEventListener("click", () => showTab(b.dataset.tab))
);

// Сразу показываем сохранённую вкладку, не дожидаясь сетевых запросов в
// startApp: иначе при перезагрузке сначала мелькает «Главная», а уже потом
// открывается нужная вкладка. Данные вкладки всё равно подгрузятся в startApp
// после проверки авторизации, поэтому здесь только переключаем видимость.
setTabVisible(readSavedTab() ?? "home");

// ---------- add form ----------
$("add-btn").addEventListener("click", () => {
  $("add-form").classList.toggle("hidden");
  $("add-start").value = toLocalInput(new Date().toISOString());
  $("add-end").value = "";
});

$("add-cancel").addEventListener("click", () => $("add-form").classList.add("hidden"));

$("add-save").addEventListener("click", async () => {
  if (!$("add-start").value) return alert("Укажите время начала");
  try {
    await api("/api/entries", {
      method: "POST",
      body: JSON.stringify({
        started_at: fromLocalInput($("add-start").value),
        ended_at: $("add-end").value ? fromLocalInput($("add-end").value) : null,
        note: $("add-note").value.trim(),
      }),
    });
    $("add-form").classList.add("hidden");
    $("add-note").value = "";
    for (const id of ["add-start", "add-end", "add-note"]) delete $(id).dataset.dirty;
    await refresh();
  } catch (e) {
    alert(e.message);
  }
});

// ---------- export ----------
const exportData = (format) => {
  const params = new URLSearchParams({ format });
  const from = $("home-export-from").value;
  const to = $("home-export-to").value;
  if (from) params.set("from", from);
  if (to) params.set("to", to);
  window.location.href = `/api/export?${params}`;
};

// ---------- edit dialog ----------
const dialog = $("edit-dialog");

const openEdit = (e) => {
  editingId = e.id;
  $("edit-start").value = toLocalInput(e.started_at);
  $("edit-end").value = e.ended_at ? toLocalInput(e.ended_at) : "";
  $("edit-note").value = e.note;
  dialog.showModal();
};

$("edit-cancel").addEventListener("click", () => dialog.close());

$("edit-save").addEventListener("click", async (ev) => {
  ev.preventDefault();
  if (!$("edit-start").value) return alert("Укажите время начала");
  try {
    await api(`/api/entries/${editingId}`, {
      method: "PATCH",
      body: JSON.stringify({
        started_at: fromLocalInput($("edit-start").value),
        ended_at: $("edit-end").value ? fromLocalInput($("edit-end").value) : null,
        note: $("edit-note").value.trim(),
      }),
    });
    dialog.close();
    await refresh();
  } catch (e) {
    alert(e.message);
  }
});

$("edit-delete").addEventListener("click", async () => {
  if (!confirm("Удалить запись?")) return;
  try {
    await api(`/api/entries/${editingId}`, { method: "DELETE" });
    dialog.close();
    await refresh();
  } catch (e) {
    alert(e.message);
  }
});

// ---------- питание ----------
let feedings = [];
let editingFeedingId = null;
const AMOUNT_KEY = "mybaby:lastAmount";

const renderFeedingJournal = () => {
  const list = $("feeding-journal");
  list.innerHTML = "";

  if (feedings.length === 0) {
    list.innerHTML = '<li class="empty">Пока нет записей</li>';
    return;
  }

  // Итоги по дням считаем заранее
  const totals = new Map();
  for (const f of feedings) {
    const key = new Date(f.at).toDateString();
    totals.set(key, (totals.get(key) || 0) + f.amount_ml);
  }

  let lastDay = null;
  for (const f of feedings) {
    const at = new Date(f.at);
    const dayKey = at.toDateString();

    if (dayKey !== lastDay) {
      lastDay = dayKey;
      const li = document.createElement("li");
      li.className = "day-label";
      li.innerHTML =
        `${escapeHtml(dayName(at))} ` +
        `<span class="feeding-day-total">(${totals.get(dayKey)} мл)</span>`;
      list.appendChild(li);
    }

    const li = document.createElement("li");
    li.className = "entry";
    li.innerHTML = `
      <div class="entry-main">
        <div class="entry-time">${at.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })}</div>
      </div>
      <div class="entry-amount">${f.amount_ml} мл</div>
    `;
    li.addEventListener("click", () => openFeedingEdit(f));
    list.appendChild(li);
  }
};

const FEEDING_AMOUNT_IDS = ["home-feeding-amount", "tab-feeding-amount"];
const FEEDING_LAST_IDS = ["home-feeding-last", "tab-feeding-last"];
const FEEDING_ELAPSED_IDS = ["home-feeding-elapsed", "tab-feeding-elapsed"];

// Поля, которые пользователь редактирует, не перезаписываются при refresh
const isDirty = (el) => el.dataset.dirty === "1";
for (const id of [
  ...FEEDING_AMOUNT_IDS,
  "feeding-add-amount",
  "feeding-add-at",
  "add-start",
  "add-end",
  "add-note",
  "toilet-add-at",
  "toilet-add-note",
]) {
  $(id).addEventListener("input", (e) => {
    e.target.dataset.dirty = "1";
  });
}

// Актуализируем время в открытых формах, если пользователь его не менял
const refreshOpenFormTimes = () => {
  const now = toLocalInput(new Date().toISOString());
  if (!$("feeding-add-form").classList.contains("hidden") && !isDirty($("feeding-add-at"))) {
    $("feeding-add-at").value = now;
  }
  if (!$("add-form").classList.contains("hidden") && !isDirty($("add-start"))) {
    $("add-start").value = now;
  }
  if (!$("toilet-add-form").classList.contains("hidden") && !isDirty($("toilet-add-at"))) {
    $("toilet-add-at").value = now;
  }
};

const prefillFeedingForm = () => {
  const saved = Number(localStorage.getItem(AMOUNT_KEY));
  const lastServer = feedings[0]?.amount_ml;
  const amount = saved || lastServer || 60;
  for (const id of [...FEEDING_AMOUNT_IDS, "feeding-add-amount"]) {
    const el = $(id);
    if (!isDirty(el)) el.value = amount;
  }
};

// Последнее кормление — статус в виджетах
const renderLastFeeding = () => {
  const last = feedings[0];
  let text = null;
  if (last) {
    const at = new Date(last.at);
    const dayStr =
      at.toDateString() === new Date().toDateString()
        ? ""
        : at.toLocaleDateString("ru-RU", { day: "numeric", month: "short" }) + " ";
    text = `Последнее кормление: ${dayStr}${at.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })} · ${last.amount_ml} мл`;
  }
  for (const id of FEEDING_LAST_IDS) {
    const el = $(id);
    el.classList.toggle("hidden", !text);
    if (text) el.textContent = text;
  }
};

// Сколько времени прошло с последнего кормления — большой таймер
const renderFeedingElapsed = () => {
  const last = feedings[0];
  for (const id of FEEDING_ELAPSED_IDS) {
    const el = $(id);
    if (last) {
      el.classList.remove("hidden");
      el.classList.add("awake");
      el.textContent = fmtClock(Date.now() - new Date(last.at).getTime());
    } else {
      el.classList.add("hidden");
    }
  }
};

// Запись «сейчас» (кнопки на главной и на вкладке питания)
const saveFeedingNow = async (amountId) => {
  const amount = Math.max(0, Math.round(Number($(amountId).value) || 0));
  try {
    await api("/api/feedings", {
      method: "POST",
      body: JSON.stringify({ at: new Date().toISOString(), amount_ml: amount }),
    });
    localStorage.setItem(AMOUNT_KEY, String(amount));
    delete $(amountId).dataset.dirty;
    await refresh();
  } catch (e) {
    alert(e.message);
  }
};

$("home-feeding-save").addEventListener("click", () => saveFeedingNow("home-feeding-amount"));
$("tab-feeding-save").addEventListener("click", () => saveFeedingNow("tab-feeding-amount"));

// ---------- добавление кормления вручную ----------
$("feeding-add-btn").addEventListener("click", () => {
  $("feeding-add-form").classList.toggle("hidden");
  $("feeding-add-at").value = toLocalInput(new Date().toISOString());
});

$("feeding-add-cancel").addEventListener("click", () => $("feeding-add-form").classList.add("hidden"));

$("feeding-add-save").addEventListener("click", async () => {
  if (!$("feeding-add-at").value) return alert("Укажите время");
  const amount = Math.max(0, Math.round(Number($("feeding-add-amount").value) || 0));
  try {
    await api("/api/feedings", {
      method: "POST",
      body: JSON.stringify({ at: fromLocalInput($("feeding-add-at").value), amount_ml: amount }),
    });
    localStorage.setItem(AMOUNT_KEY, String(amount));
    $("feeding-add-form").classList.add("hidden");
    delete $("feeding-add-amount").dataset.dirty;
    delete $("feeding-add-at").dataset.dirty;
    await refresh();
  } catch (e) {
    alert(e.message);
  }
});

// ---------- диалог кормления ----------
const feedingDialog = $("feeding-dialog");

const openFeedingEdit = (f) => {
  editingFeedingId = f.id;
  $("feeding-edit-at").value = toLocalInput(f.at);
  $("feeding-edit-amount").value = f.amount_ml;
  feedingDialog.showModal();
};

$("feeding-edit-cancel").addEventListener("click", () => feedingDialog.close());

$("feeding-edit-save").addEventListener("click", async (ev) => {
  ev.preventDefault();
  try {
    await api(`/api/feedings/${editingFeedingId}`, {
      method: "PATCH",
      body: JSON.stringify({
        at: fromLocalInput($("feeding-edit-at").value),
        amount_ml: Math.max(0, Math.round(Number($("feeding-edit-amount").value) || 0)),
      }),
    });
    feedingDialog.close();
    await refresh();
  } catch (e) {
    alert(e.message);
  }
});

$("feeding-edit-delete").addEventListener("click", async () => {
  if (!confirm("Удалить запись?")) return;
  try {
    await api(`/api/feedings/${editingFeedingId}`, { method: "DELETE" });
    feedingDialog.close();
    await refresh();
  } catch (e) {
    alert(e.message);
  }
});

// ---------- покаканья ----------
let poops = [];
let editingPoopId = null;

const renderToiletJournal = () => {
  const list = $("toilet-journal");
  list.innerHTML = "";

  if (poops.length === 0) {
    list.innerHTML = '<li class="empty">Пока нет записей</li>';
    return;
  }

  // Итоги по дням считаем заранее
  const totals = new Map();
  for (const p of poops) {
    const key = new Date(p.at).toDateString();
    totals.set(key, (totals.get(key) || 0) + 1);
  }

  let lastDay = null;
  for (const p of poops) {
    const at = new Date(p.at);
    const dayKey = at.toDateString();

    if (dayKey !== lastDay) {
      lastDay = dayKey;
      const li = document.createElement("li");
      li.className = "day-label";
      li.innerHTML =
        `${escapeHtml(dayName(at))} ` +
        `<span class="feeding-day-total">(${totals.get(dayKey)})</span>`;
      list.appendChild(li);
    }

    const li = document.createElement("li");
    li.className = "entry";
    li.innerHTML = `
      <div class="entry-main">
        <div class="entry-time">💩 ${at.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })}</div>
        ${p.note ? `<div class="entry-note">${escapeHtml(p.note)}</div>` : ""}
      </div>
    `;
    li.addEventListener("click", () => openPoopEdit(p));
    list.appendChild(li);
  }
};

// Быстрая запись «сейчас» (время — текущее, комментарий по желанию)
$("toilet-save").addEventListener("click", async () => {
  const note = $("toilet-note").value.trim();
  try {
    await api("/api/poops", {
      method: "POST",
      body: JSON.stringify({ at: new Date().toISOString(), note }),
    });
    $("toilet-note").value = "";
    await refresh();
  } catch (e) {
    alert(e.message);
  }
});

$("home-toilet-save").addEventListener("click", async () => {
  const note = $("home-toilet-note").value.trim();
  try {
    await api("/api/poops", {
      method: "POST",
      body: JSON.stringify({ at: new Date().toISOString(), note }),
    });
    $("home-toilet-note").value = "";
    await refresh();
  } catch (e) {
    alert(e.message);
  }
});

// ---------- добавление покаканья вручную ----------
$("toilet-add-btn").addEventListener("click", () => {
  $("toilet-add-form").classList.toggle("hidden");
  $("toilet-add-at").value = toLocalInput(new Date().toISOString());
});

$("toilet-add-cancel").addEventListener("click", () => $("toilet-add-form").classList.add("hidden"));

$("toilet-add-save").addEventListener("click", async () => {
  if (!$("toilet-add-at").value) return alert("Укажите время");
  try {
    await api("/api/poops", {
      method: "POST",
      body: JSON.stringify({
        at: fromLocalInput($("toilet-add-at").value),
        note: $("toilet-add-note").value.trim(),
      }),
    });
    $("toilet-add-form").classList.add("hidden");
    $("toilet-add-note").value = "";
    for (const id of ["toilet-add-at", "toilet-add-note"]) delete $(id).dataset.dirty;
    await refresh();
  } catch (e) {
    alert(e.message);
  }
});

// ---------- диалог покаканья ----------
const toiletDialog = $("toilet-dialog");

const openPoopEdit = (p) => {
  editingPoopId = p.id;
  $("toilet-edit-at").value = toLocalInput(p.at);
  $("toilet-edit-note").value = p.note;
  toiletDialog.showModal();
};

$("toilet-edit-cancel").addEventListener("click", () => toiletDialog.close());

$("toilet-edit-save").addEventListener("click", async (ev) => {
  ev.preventDefault();
  if (!$("toilet-edit-at").value) return alert("Укажите время");
  try {
    await api(`/api/poops/${editingPoopId}`, {
      method: "PATCH",
      body: JSON.stringify({
        at: fromLocalInput($("toilet-edit-at").value),
        note: $("toilet-edit-note").value.trim(),
      }),
    });
    toiletDialog.close();
    await refresh();
  } catch (e) {
    alert(e.message);
  }
});

$("toilet-edit-delete").addEventListener("click", async () => {
  if (!confirm("Удалить запись?")) return;
  try {
    await api(`/api/poops/${editingPoopId}`, { method: "DELETE" });
    toiletDialog.close();
    await refresh();
  } catch (e) {
    alert(e.message);
  }
});

// ---------- визуализация дня ----------
const DAY_MS = 24 * 60 * 60 * 1000;

const renderDay = () => {
  if (!$("home-day-date").value) {
    $("home-day-date").value = toLocalInput(new Date().toISOString()).slice(0, 10);
  }
  const d = $("home-day-date").value;
  if (!d) return;
  const { entries: dayEntries, feedings: dayFeedings } = dayData();

  const dayStart = new Date(`${d}T00:00:00`).getTime();
  const dayEnd = dayStart + DAY_MS;
  const now = Date.now();
  const timeline = $("home-timeline");
  timeline.innerHTML = "";

  // Часы 0..24: подписи располагаются в два ряда (над и под шкалой) в шахматном
  // порядке, чтобы соседние отметки не слипались. Подписи позиционируются
  // абсолютно ровно на своей часовой отметке (left = доля суток); крайние
  // выравниваются по краям. На узких экранах (мобильные) шаг 4 часа:
  // низ — 0, 4, 8 … 24, верх — 2, 6, 10 … 22
  const hourLabel = (h) => {
    const left = (h / 24) * 100;
    const shift = h === 0 ? "translateX(0)" : h === 24 ? "translateX(-100%)" : "translateX(-50%)";
    return `<span style="left:${left}%;transform:${shift}">${h}</span>`;
  };
  const below = [];
  const above = [];
  if (timeline.clientWidth < 380) {
    for (let h = 0; h <= 24; h += 4) below.push(hourLabel(h));
    for (let h = 2; h <= 22; h += 4) above.push(hourLabel(h));
  } else {
    for (let h = 0; h <= 24; h++) {
      (h % 2 === 0 ? below : above).push(hourLabel(h));
    }
  }
  $("home-hours").innerHTML = below.join("");
  $("home-hours-top").innerHTML = above.join("");

  // Сегменты сна (обрезаем по границам дня, включая сон с прошлых суток)
  let sleepMs = 0;
  for (const e of dayEntries) {
    const s = new Date(e.started_at).getTime();
    const en = e.ended_at ? new Date(e.ended_at).getTime() : now;
    const segStart = Math.max(s, dayStart);
    const segEnd = Math.min(en, dayEnd, now);
    if (segStart >= segEnd) continue;
    sleepMs += segEnd - segStart;

    const div = document.createElement("div");
    div.className = "tl-sleep";
    div.style.left = `${((segStart - dayStart) / DAY_MS) * 100}%`;
    div.style.width = `${((segEnd - segStart) / DAY_MS) * 100}%`;
    const f = (t) => new Date(t).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
    div.title = `Сон: ${f(segStart)} – ${en > now ? "…" : f(segEnd)}`;
    timeline.appendChild(div);
  }

  // Метки кормлений
  let dayMl = 0;
  for (const fd of dayFeedings) {
    const t = new Date(fd.at).getTime();
    if (t < dayStart || t >= dayEnd) continue;
    dayMl += fd.amount_ml;

    const div = document.createElement("div");
    div.className = "tl-feed";
    div.style.left = `${((t - dayStart) / DAY_MS) * 100}%`;
    div.title = `${new Date(t).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })} — ${fd.amount_ml} мл`;
    timeline.appendChild(div);
  }

  $("home-stats").innerHTML = `
    <span>😴 Сон: <b>${fmtDuration(sleepMs)}</b></span>
    <span>🍼 Еда: <b>${dayMl} мл</b></span>
  `;
};

$("home-day-date").addEventListener("change", () => {
  const d = $("home-day-date").value;
  if (!d) return;
  if (d === todayStr()) {
    overviewDate = "";
    renderDay();
  } else {
    overviewDate = d;
    loadDayOverview(d).then(renderDay);
  }
});

// Пересчитываем схему подписей часов при изменении ширины экрана
let resizeTimer = null;
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(renderDay, 200);
});

// ---------- обзор недели ----------
let weekOffset = 0; // 0 = текущая неделя
const WEEKDAYS = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];

// Полночь понедельника выбранной недели (неделя начинается с понедельника)
const startOfWeek = (offset) => {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7) + offset * 7);
  return d;
};

// Компактный формат часов для подписи над столбцом: «8,5 ч» / «11 ч»
const fmtHoursShort = (ms) => {
  const h = ms / 3600000;
  return `${(h >= 10 ? Math.round(h) : Math.round(h * 10) / 10).toLocaleString("ru-RU")} ч`;
};

const renderWeek = () => {
  const ws = startOfWeek(weekOffset);
  const we = new Date(ws);
  we.setDate(we.getDate() + 7);
  const wsT = ws.getTime();
  const weT = we.getTime();
  const { entries: wEntries, feedings: wFeedings, poops: wPoops } =
    weekRangeLoaded ? { entries: weekRangeEntries, feedings: weekRangeFeedings, poops: weekRangePoops } : { entries, feedings, poops };
  const now = Date.now();
  const fmtShort = (d) => d.toLocaleDateString("ru-RU", { day: "numeric", month: "short" });

  $("week-label").textContent = `${fmtShort(ws)} — ${fmtShort(new Date(weT - 1))}`;
  $("week-next").disabled = weekOffset >= 0;

  // --- агрегация по дням недели ---
  const sleepByDay = sleepMsByDay(wsT, weT, wEntries);
  const feedByDay = new Map(); // toDateString -> { count, ml }
  for (const f of wFeedings) {
    const t = new Date(f.at).getTime();
    if (t < wsT || t >= weT) continue;
    const key = new Date(t).toDateString();
    const cur = feedByDay.get(key) || { count: 0, ml: 0 };
    cur.count += 1;
    cur.ml += f.amount_ml;
    feedByDay.set(key, cur);
  }
  const poopByDay = new Map(); // toDateString -> count
  for (const p of wPoops) {
    const t = new Date(p.at).getTime();
    if (t < wsT || t >= weT) continue;
    const key = new Date(t).toDateString();
    poopByDay.set(key, (poopByDay.get(key) || 0) + 1);
  }

  const days = Array.from({ length: 7 }, (_, i) => {
    const d = new Date(ws);
    d.setDate(d.getDate() + i);
    return d;
  });
  const todayKey = new Date().toDateString();

  // --- график: 7 столбцов, высота ∝ часам сна ---
  const maxMs = Math.max(...days.map((d) => sleepByDay.get(d.toDateString()) || 0), 3600000);
  const chart = $("week-chart");
  chart.innerHTML = "";
  for (const d of days) {
    const key = d.toDateString();
    const ms = sleepByDay.get(key) || 0;
    const isFuture = d.getTime() > now;
    const h = ms > 0 ? Math.max(6, Math.round((ms / maxMs) * 100)) : 0;
    const col = document.createElement("div");
    col.className = "wc-col" + (key === todayKey ? " today" : "") + (isFuture ? " future" : "");
    col.innerHTML = `
      <span class="wc-val">${ms ? fmtHoursShort(ms) : ""}</span>
      <div class="wc-bar" style="height:${h}%"></div>
      <span class="wc-day">${WEEKDAYS[(d.getDay() + 6) % 7]}</span>
    `;
    chart.appendChild(col);
  }

  // --- таблица по дням; клик — «Обзор дня» за эту дату ---
  const table = $("week-table");
  table.innerHTML =
    "<thead><tr><th>День</th><th>😴 Сон</th><th>🍼 Кол-во</th><th>Объём</th><th>💩 Туалет</th></tr></thead>";
  const tbody = document.createElement("tbody");
  for (const d of days) {
    const key = d.toDateString();
    const ms = sleepByDay.get(key) || 0;
    const fd = feedByDay.get(key);
    const isFuture = d.getTime() > now;
    const tr = document.createElement("tr");
    tr.className = (key === todayKey ? "today-row" : "") + (isFuture ? " future" : "");
    tr.innerHTML = `
      <td>${fmtShort(d)}</td>
      <td>${ms ? fmtDuration(ms) : "—"}</td>
      <td>${fd ? fd.count : "—"}</td>
      <td>${fd ? fd.ml + " мл" : "—"}</td>
      <td>${poopByDay.get(key) ?? "—"}</td>
    `;
    tr.addEventListener("click", () => {
      const dd = fmtDay(d);
      $("home-day-date").value = dd;
      if (dd === todayStr()) {
        overviewDate = "";
        renderDay();
        showTab("home");
      } else {
        overviewDate = dd;
        loadDayOverview(dd).then(() => { renderDay(); showTab("home"); });
      }
    });
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);

  // --- сводка ---
  const totalSleep = [...sleepByDay.values()].reduce((a, b) => a + b, 0);
  const totalFeed = [...feedByDay.values()].reduce(
    (a, b) => ({ count: a.count + b.count, ml: a.ml + b.ml }),
    { count: 0, ml: 0 }
  );
  // Средние считаем только по дням, в которых есть хоть одна запись
  // (пустые дни не размывают средние значения)
  const countedDays = Math.max(
    1,
    days.filter((d) => {
      if (d.getTime() > now) return false;
      const key = d.toDateString();
      return (sleepByDay.get(key) || 0) > 0 || feedByDay.has(key);
    }).length
  );
  const avgFeedMl = totalFeed.count ? Math.round(totalFeed.ml / totalFeed.count) : 0;
  const avgMlPerDay = Math.round(totalFeed.ml / countedDays);
  const totalPoop = [...poopByDay.values()].reduce((a, b) => a + b, 0);
  $("week-summary").innerHTML = `
    <span>😴 Сон: <b>${fmtDuration(totalSleep)}</b> · ${fmtDuration(totalSleep / countedDays)}/сут</span>
    <span>🍼 Кормлений: <b>${totalFeed.count}</b> · ${(totalFeed.count / countedDays).toLocaleString("ru-RU", { maximumFractionDigits: 1 })}/сут</span>
    <span>🥛 Объём: <b>${totalFeed.ml} мл</b> · ${avgMlPerDay} мл/сут · среднее ${avgFeedMl} мл</span>
    <span>💩 Туалет: <b>${totalPoop}</b> · ${totalPoop ? (totalPoop / countedDays).toLocaleString("ru-RU", { maximumFractionDigits: 1 }) : 0}/сут</span>
  `;
};

$("week-prev").addEventListener("click", () => {
  weekOffset -= 1;
  loadWeekRange(weekOffset).then(renderWeek);
});
$("week-next").addEventListener("click", () => {
  weekOffset += 1;
  loadWeekRange(weekOffset).then(renderWeek);
});

// ---------- главная: действия ----------
$("home-export-csv").addEventListener("click", () => exportData("csv"));
$("home-export-json").addEventListener("click", () => exportData("json"));

const importJson = async (file) => {
  const data = JSON.parse(await file.text());

  // Полный экспорт: { entries: [...], feedings: [...], poops: [...] }
  if (!Array.isArray(data) && (Array.isArray(data?.entries) || Array.isArray(data?.feedings) || Array.isArray(data?.poops))) {
    const s = data.entries?.length || 0;
    const f = data.feedings?.length || 0;
    const p = data.poops?.length || 0;
    if (s + f + p === 0) throw new Error("файл не содержит записей");
    if (
      !confirm(
        `В файле: сон — ${s}, кормлений — ${f}, туалет — ${p}. Импортировать?`
      )
    )
      return;
    const res = await api("/api/import", { method: "POST", body: JSON.stringify(data) });
    alert(`Импортировано: сон — ${res.importedEntries}, кормлений — ${res.importedFeedings}, туалет — ${res.importedPoops}`);
  } else {
    // Массив одного типа
    const items = Array.isArray(data) ? data : data.items;
    if (!Array.isArray(items) || items.length === 0) {
      throw new Error("файл не содержит записей");
    }
    const hasAmount = items.some((it) => it?.amount_ml !== undefined);
    const hasStartedAt = items.some((it) => it?.started_at !== undefined);
    const type = hasAmount ? "feedings" : hasStartedAt ? "entries" : "poops";
    const label = type === "feedings" ? "кормления" : type === "poops" ? "туалет" : "сон";
    if (!confirm(`Записей в файле: ${items.length}. Импортировать как «${label}»?`)) return;

    const res = await api(`/api/import?type=${type}`, {
      method: "POST",
      body: JSON.stringify(items),
    });
    alert(`Импортировано: сон — ${res.importedEntries}, feedings — ${res.importedFeedings}, туалет — ${res.importedPoops}`);
  }
  await refresh();
};

$("home-import-btn").addEventListener("click", () => $("home-import-file").click());
$("home-import-file").addEventListener("change", async (ev) => {
  const file = ev.target.files[0];
  if (!file) return;
  try {
    await importJson(file);
  } catch (e) {
    alert(`Ошибка импорта: ${e.message}`);
  }
  ev.target.value = "";
});

// ---------- план ----------
// Экран доступен, только если сервер сообщил, что заданы OPENAI_API_KEY и OPENAI_MODEL.
const predictionState = {
  enabled: false,
  timezone: "",
  payload: null,
  stale: false,
  generating: false,
  error: null,
  autoRefresh: true,
};
let predictionProfileLoaded = false;
let predictionPoll = null;

const PREDICTION_PENDING = "⏳ Составляю план… Можно закрыть страницу — генерация продолжится на сервере.";

const predictionTime = (iso) =>
  new Date(iso).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });

const loadPredictionProfile = async () => {
  if (predictionProfileLoaded) return;
  try {
    const profile = await api("/api/profile");
    const birth = $("prediction-birth");
    const sex = $("prediction-sex");
    const notes = $("prediction-notes");
    const auto = $("prediction-auto");
    if (birth.dataset.dirty !== "1") birth.value = profile.birth_date || "";
    if (sex.dataset.dirty !== "1") sex.value = profile.sex || "";
    if (notes.dataset.dirty !== "1") notes.value = profile.notes || "";
    if (auto.dataset.dirty !== "1") auto.checked = profile.auto_refresh !== false;
    predictionState.autoRefresh = profile.auto_refresh !== false;
    predictionProfileLoaded = true;
  } catch {
    /* профиль не критичен для работы экрана */
  }
};

const savePredictionProfile = async () => {
  const birth = $("prediction-birth").value || null;
  const sex = $("prediction-sex").value || null;
  const notes = $("prediction-notes").value.trim();
  const auto = $("prediction-auto").checked;
  try {
    await api("/api/profile", {
      method: "PATCH",
      body: JSON.stringify({ birth_date: birth, sex, notes, auto_refresh: auto }),
    });
    for (const id of ["prediction-birth", "prediction-sex", "prediction-notes", "prediction-auto"]) {
      delete $(id).dataset.dirty;
    }
    predictionState.autoRefresh = auto;
    await loadPrediction();
    setPredictionNote(
      auto
        ? "Профиль сохранён — план обновится автоматически при новых записях."
        : "Профиль сохранён."
    );
  } catch (e) {
    setPredictionNote(e.message, "error");
  }
};

for (const id of ["prediction-birth", "prediction-sex", "prediction-notes", "prediction-auto"]) {
  $(id).addEventListener("input", (e) => {
    e.target.dataset.dirty = "1";
  });
  $(id).addEventListener("change", (e) => {
    e.target.dataset.dirty = "1";
  });
}
$("prediction-profile-save").addEventListener("click", savePredictionProfile);

const setPredictionNote = (text, kind = "") => {
  const el = $("prediction-status");
  el.className = "prediction-status" + (kind ? ` ${kind}` : "");
  el.textContent = text;
  el.classList.toggle("hidden", !text);
};

const renderPredictionMeta = () => {
  const meta = $("prediction-meta");
  const p = predictionState.payload;
  if (!p) {
    meta.textContent = "";
    return;
  }
  const created = new Date(p.created_at);
  const createdStr = created.toLocaleString("ru-RU", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
  const tz = predictionState.timezone || p.timezone || "";
  const secs =
    typeof p.duration_ms === "number" ? ` · генерация ${formatDuration(p.duration_ms)}` : "";
  meta.textContent = `${p.model} · ${createdStr}${secs}${tz ? ` · время местное (${tz})` : ""}`;
};

// «0,8 с» / «12 с» / «2 мин 5 с»
const formatDuration = (ms) => {
  if (ms < 1000) return `${(ms / 1000).toFixed(1).replace(".", ",")} с`;
  const secs = Math.round(ms / 1000);
  if (secs < 60) return `${secs} с`;
  return `${Math.floor(secs / 60)} мин ${secs % 60} с`;
};

// Подписи часов 0..24 в шахматном порядке, как в «Обзоре дня»
const predictionClockLabels = () => {
  const hourLabel = (h) => {
    const left = (h / 24) * 100;
    const shift = h === 0 ? "translateX(0)" : h === 24 ? "translateX(-100%)" : "translateX(-50%)";
    return `<span style="left:${left}%;transform:${shift}">${h}</span>`;
  };
  const below = [];
  const above = [];
  if (window.innerWidth < 480) {
    for (let h = 0; h <= 24; h += 4) below.push(hourLabel(h));
    for (let h = 2; h <= 22; h += 4) above.push(hourLabel(h));
  } else {
    for (let h = 0; h <= 24; h++) (h % 2 === 0 ? below : above).push(hourLabel(h));
  }
  return { top: above.join(""), bottom: below.join("") };
};

const renderPredictionDay = (day) => {
  const card = document.createElement("div");
  card.className = "prediction-day";

  const d = new Date(`${day.date}T00:00:00`);
  const head = document.createElement("div");
  head.className = "prediction-day-head";
  head.innerHTML = `<b>${escapeHtml(dayName(d))}</b>`;
  card.appendChild(head);

  const wrap = document.createElement("div");
  wrap.className = "timeline-wrap";
  const top = document.createElement("div");
  top.className = "timeline-hours timeline-hours-top";
  const timeline = document.createElement("div");
  timeline.className = "timeline prediction-timeline";
  const bottom = document.createElement("div");
  bottom.className = "timeline-hours";
  const labels = predictionClockLabels();
  top.innerHTML = labels.top;
  bottom.innerHTML = labels.bottom;
  wrap.append(top, timeline, bottom);
  card.appendChild(wrap);

  // Позиции считаем в границах календарных суток
  const dayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const dayEnd = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
  const dayMs = dayEnd - dayStart;
  const pct = (t) => ((t - dayStart) / dayMs) * 100;

  for (const ev of day.events) {
    const s = new Date(ev.start).getTime();
    const e = ev.end ? new Date(ev.end).getTime() : s;
    if (ev.type === "sleep") {
      const segStart = Math.max(s, dayStart);
      const segEnd = Math.min(e, dayEnd);
      if (segStart >= segEnd) continue;
      const div = document.createElement("div");
      div.className = "tl-sleep tl-predict-sleep";
      div.style.left = `${pct(segStart)}%`;
      div.style.width = `${((segEnd - segStart) / dayMs) * 100}%`;
      div.title = `Сон: ${predictionTime(ev.start)} – ${predictionTime(ev.end)}`;
      timeline.appendChild(div);
    } else if (ev.type === "feeding") {
      if (s < dayStart || s >= dayEnd) continue;
      const div = document.createElement("div");
      div.className = "tl-feed tl-predict-feed";
      div.style.left = `${pct(s)}%`;
      div.title = `Кормление: ${predictionTime(ev.start)}${
        ev.amount_ml != null ? ` — ${ev.amount_ml} мл` : ""
      }`;
      timeline.appendChild(div);
    } else {
      if (s < dayStart || s >= dayEnd) continue;
      const div = document.createElement("div");
      div.className = "tl-poop";
      div.style.left = `${pct(s)}%`;
      div.title = `Туалет: ${predictionTime(ev.start)}${ev.note ? ` — ${ev.note}` : ""}`;
      timeline.appendChild(div);
    }
  }

  if (day.events.length) {
    const list = document.createElement("ul");
    list.className = "prediction-events";
    for (const ev of day.events) {
      const li = document.createElement("li");
      if (ev.type === "sleep") {
        const dur = ev.end ? fmtDuration(new Date(ev.end) - new Date(ev.start)) : "";
        li.textContent = `😴 Сон ${predictionTime(ev.start)} – ${predictionTime(ev.end)}${
          dur ? ` · ${dur}` : ""
        }${ev.note ? ` · ${ev.note}` : ""}`;
      } else if (ev.type === "feeding") {
        li.textContent = `🍼 Кормление ${predictionTime(ev.start)}${
          ev.amount_ml != null ? ` · ${ev.amount_ml} мл` : ""
        }${ev.note ? ` · ${ev.note}` : ""}`;
      } else {
        li.textContent = `💩 Туалет ${predictionTime(ev.start)}${ev.note ? ` · ${ev.note}` : ""}`;
      }
      list.appendChild(li);
    }
    card.appendChild(list);
  }

  if (day.tips?.length) {
    const tips = document.createElement("ul");
    tips.className = "prediction-tips";
    for (const tip of day.tips) {
      const li = document.createElement("li");
      li.textContent = tip;
      tips.appendChild(li);
    }
    card.appendChild(tips);
  }

  return card;
};

const renderPrediction = () => {
  const payload = predictionState.payload;
  const body = $("prediction-body");
  const refreshBtn = $("prediction-refresh");
  const generateBtn = $("prediction-generate");
  // Пока идёт генерация, кнопки недоступны
  refreshBtn.disabled = predictionState.generating;
  generateBtn.disabled = predictionState.generating;
  // Сохраняем раскрытое состояние блока игр между перерисовками при опросе
  const playOpen = $("prediction-play-details")?.open ?? false;
  body.innerHTML = "";
  renderPredictionMeta();

  if (!payload) {
    body.classList.add("hidden");
    $("prediction-refresh").classList.add("hidden");
    if (predictionState.generating) {
      $("prediction-empty").classList.add("hidden");
      setPredictionNote(PREDICTION_PENDING);
    } else {
      $("prediction-empty").classList.remove("hidden");
      setPredictionNote(predictionState.error?.message || "", predictionState.error ? "error" : "");
    }
    return;
  }

  $("prediction-empty").classList.add("hidden");
  body.classList.remove("hidden");
  $("prediction-refresh").classList.remove("hidden");

  if (payload.summary) {
    const p = document.createElement("p");
    p.className = "prediction-summary";
    p.textContent = payload.summary;
    body.appendChild(p);
  }

  if (payload.play?.length) {
    const block = document.createElement("details");
    block.className = "prediction-play";
    block.id = "prediction-play-details";
    block.open = playOpen; // по умолчанию свёрнут
    const title = document.createElement("summary");
    title.className = "prediction-section-title";
    title.textContent = "🧸 Как играть и общаться";
    const list = document.createElement("ul");
    list.className = "prediction-play-list";
    for (const idea of payload.play) {
      const li = document.createElement("li");
      li.textContent = idea;
      list.appendChild(li);
    }
    block.append(title, list);
    body.appendChild(block);
  }

  for (const day of payload.days) body.appendChild(renderPredictionDay(day));

  if (predictionState.generating) setPredictionNote(PREDICTION_PENDING);
  else if (predictionState.error) setPredictionNote(predictionState.error.message, "error");
  else if (predictionState.stale)
    setPredictionNote(
      predictionState.autoRefresh
        ? "Данные изменились — план обновится автоматически."
        : "Данные изменились — обновите план, чтобы учесть новые записи."
    );
  else setPredictionNote("");
};

const stopPredictionPolling = () => {
  if (predictionPoll) {
    clearInterval(predictionPoll);
    predictionPoll = null;
  }
};

const startPredictionPolling = () => {
  if (predictionPoll) return;
  predictionPoll = setInterval(() => loadPrediction(true), 3000);
};

const networkErrorText = (e) =>
  e?.message === "Failed to fetch"
    ? "Не удалось связаться с сервером. Проверьте соединение и повторите."
    : e.message;

async function loadPrediction(fromPoll = false) {
  if (!predictionState.enabled) return;
  await loadPredictionProfile();
  try {
    const data = await api("/api/prediction");
    predictionState.payload = data.prediction;
    predictionState.stale = !!data.stale;
    predictionState.generating = !!data.generating;
    predictionState.error = data.error || null;
    if (data.prediction?.timezone) predictionState.timezone = data.prediction.timezone;
    renderPrediction();
    if (predictionState.generating) startPredictionPolling();
    else stopPredictionPolling();
  } catch (e) {
    if (fromPoll) stopPredictionPolling();
    predictionState.generating = false;
    predictionState.error = { message: networkErrorText(e) };
    renderPrediction();
  }
}

const loadPredictionStatus = async () => {
  try {
    const status = await api("/api/prediction/status");
    predictionState.enabled = !!status.enabled;
    predictionState.timezone = status.timezone || "";
    $("prediction-menu-item").classList.toggle("hidden", !predictionState.enabled);
    if (!predictionState.enabled) {
      if (!$("tab-prediction").classList.contains("hidden")) showTab("home");
    } else if (!$("tab-prediction").classList.contains("hidden")) {
      loadPrediction();
    }
  } catch {
    $("prediction-menu-item").classList.add("hidden");
    if (!$("tab-prediction").classList.contains("hidden")) showTab("home");
  }
};

// force=true — пересчитать план заново, даже если данные не менялись
const generatePrediction = async (force = false) => {
  if (!predictionState.enabled) return;
  const btn = $("prediction-generate");
  const refreshBtn = $("prediction-refresh");
  if (btn.disabled) return;

  // Генерация уже идёт — просто показываем прогресс и опрос
  if (predictionState.generating) {
    setPredictionNote(PREDICTION_PENDING);
    startPredictionPolling();
    return;
  }

  btn.disabled = true;
  refreshBtn.disabled = true;
  predictionState.generating = true;
  predictionState.error = null;
  setPredictionNote(PREDICTION_PENDING);
  try {
    const data = await api("/api/prediction", {
      method: "POST",
      body: JSON.stringify({ force }),
    });
    if (data.prediction) {
      predictionState.payload = data.prediction;
      predictionState.stale = false;
      predictionState.generating = false;
      renderPrediction();
    } else {
      renderPrediction();
      startPredictionPolling();
    }
  } catch (e) {
    predictionState.generating = false;
    predictionState.error = { message: networkErrorText(e) };
    renderPrediction();
  } finally {
    btn.disabled = predictionState.generating;
    refreshBtn.disabled = predictionState.generating;
  }
};

$("prediction-generate").addEventListener("click", () => generatePrediction(false));
// «Обновить план» — принудительный пересчёт
$("prediction-refresh").addEventListener("click", () => generatePrediction(true));

// ---------- boot ----------
const refresh = async () => {
  [entries, active, feedings, poops] = await Promise.all([
    api("/api/entries"),
    api("/api/active"),
    api("/api/feedings"),
    api("/api/poops"),
  ]);
  renderTimer();
  tick();
  renderJournal();
  prefillFeedingForm();
  renderFeedingJournal();
  renderLastFeeding();
  renderToiletJournal();
  if (overviewDate) await loadDayOverview(overviewDate);
  if (weekRangeLoaded) await loadWeekRange(weekOffset);
  renderDay();
  renderWeek();
  refreshOpenFormTimes();
  // Если вкладка прогноза открыта — обновляем только статус «устарело» (без вызова ИИ)
  if (predictionState.payload && !$("tab-prediction").classList.contains("hidden")) loadPrediction();
};

// ---------- авторизация ----------
let authEnabled = false;
let currentUser = null;
let appStarted = false;

const showLogin = (message = "") => {
  currentUser = null;
  closeWs();
  appStarted = false;
  $("login-screen").classList.remove("hidden");
  $("auth-user").classList.add("hidden");
  $("auth-logout").classList.add("hidden");
  const error = $("login-error");
  error.textContent = message;
  error.classList.toggle("hidden", !message);
  setTimeout(() => $("login-name").focus(), 0);
};

// Вызывается api() при 401: сессия истекла или сервер перезапустился.
// Показываем форму входа без перезагрузки страницы.
const handleSessionExpired = (message) => {
  for (const tab of TABS) $(`tab-${tab}`)?.classList.add("hidden");
  closeMoreMenu();
  showLogin(message);
};

const hideLogin = () => $("login-screen").classList.add("hidden");

const updateAuthUI = () => {
  $("auth-user").textContent = currentUser ? `👤 ${currentUser}` : "";
  $("auth-user").classList.toggle("hidden", !currentUser);
  $("auth-logout").classList.toggle("hidden", !currentUser);
};

// WebSocket не открываем, пока пользователь не вошёл
const closeWs = () => {
  if (!ws) return;
  const socket = ws;
  ws = null;
  socket.onclose = null;
  socket.close();
};

$("login-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const btn = $("login-submit");
  const error = $("login-error");
  error.classList.add("hidden");
  btn.disabled = true;
  try {
    const data = await api("/api/auth/login", {
      method: "POST",
      authOptional: true,
      body: JSON.stringify({
        login: $("login-name").value.trim(),
        password: $("login-password").value,
      }),
    });
    if (data?.token) setToken(data.token);
    location.reload();
  } catch (e) {
    error.textContent = e.message;
    error.classList.remove("hidden");
    $("login-password").value = "";
    $("login-password").focus();
  } finally {
    btn.disabled = false;
  }
});

$("auth-logout").addEventListener("click", async () => {
  try {
    await api("/api/auth/logout", { method: "POST", authOptional: true });
  } catch {
    /* всё равно перезагружаемся */
  }
  setToken(null);
  closeWs();
  location.reload();
});

// ---------- WebSocket: сервер сообщает об изменениях ----------
let ws = null;
const connectWs = async (purpose) => {
  if ((authEnabled && !currentUser) || ws) return;
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  let ticket = "";
  if (authEnabled) {
    try {
      const data = await api("/api/auth/ws-ticket", { method: "POST", authOptional: true });
      ticket = data?.ticket ? `?ticket=${encodeURIComponent(data.ticket)}` : "";
    } catch {
      /* без билета сервер отклонит соединение — попробуем позже */
    }
  }
  if (ws) return;
  const socket = new WebSocket(`${proto}//${location.host}/ws${ticket}`);
  ws = socket;
  socket.onmessage = (ev) => {
    try {
      if (JSON.parse(ev.data).type === "changed") refresh();
    } catch {
      /* игнорируем некорректные сообщения */
    }
  };
  socket.onclose = () => {
    if (ws !== socket) return;
    ws = null;
    setTimeout(() => connectWs(), 3000); // авто-переподключение
  };
  socket.onerror = () => socket.close();
};

const startApp = async () => {
  if (appStarted) return;
  appStarted = true;
  try {
    await refresh();
    await loadPredictionStatus();
    const saved = readSavedTab();
    let tab = saved ?? "home";
    if (tab === "prediction" && !predictionState.enabled) tab = "home";
    showTab(tab, false);
    connectWs();
  } catch (e) {
    // 401 уже обработан в api() перезагрузкой; остальное просто логируем
    console.error(e);
  }
};

const boot = async () => {
  let status;
  try {
    status = await api("/api/auth/status", { authOptional: true });
  } catch {
    showLogin("Не удалось связаться с сервером");
    return;
  }

  authEnabled = Boolean(status?.enabled);
  if (!authEnabled) {
    hideLogin();
    await startApp();
    return;
  }

  if (status.authenticated && status.login) {
    currentUser = status.login;
    updateAuthUI();
    hideLogin();
    await startApp();
  } else {
    showLogin();
  }
};

boot();

setInterval(() => {
  tick();
  if (entries.some((e) => !e.ended_at)) renderJournal(); // обновляем длительность активных
}, 1000);

// ---------- PWA: установка отдельным окном ----------
// SW нужен только для того, чтобы Chrome предложил «Установить приложение»
// (отдельное окно без браузерной обвязки). Работает только на localhost/HTTPS —
// по IP из локальной сети браузер считает источник небезопасным и SW не регистрирует.
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => {
      /* не критично: приложение работает и без SW */
    });
  });
}

// ---------- Шум для сна ----------
// Играем через Web Audio: файл декодируется целиком и крутится сэмпл-в-сэмпл
// (loop = true). У <audio loop> на стыке файла есть щель в несколько мс —
// на коротком лупе она слышна как тик.
const NOISE_KEY = "mybaby.noise";
const noiseCard = $("noise-card");
const noiseBtn = $("noise-toggle");
const noiseIcon = $("noise-icon");
const noiseLabel = $("noise-label");
const noiseState = $("noise-state");
const noiseVolume = $("noise-volume");
const noiseVolIcon = $("noise-vol-icon");
const noiseOffAfter = $("noise-off-after");
const noiseCountdown = $("noise-countdown");
const noiseSrcBtns = Array.from(document.querySelectorAll(".noise-src"));
const DEFAULT_SRC = noiseSrcBtns[0]?.dataset.src ?? "white_noise.mp3";

const noiseSettings = (() => {
  try {
    return JSON.parse(localStorage.getItem(NOISE_KEY) ?? "{}") ?? {};
  } catch {
    return {};
  }
})();

// Текущий выбранный звук (файл лежит рядом с index.html)
let noiseSrc = DEFAULT_SRC;
// Таймер автоотключения: момент времени, когда выключить (0 — без таймера)
let noiseStopAt = 0;

let noiseVolumeValue = 0.6;
let noiseCtx = null;
let noiseGain = null;
let noiseNode = null; // AudioBufferSourceNode текущего звука
let noisePlaying = false;
let noiseOffset = 0; // позиция в буфере — чтобы пауза/продолжение не сбивались
let noiseStartedAt = 0; // noiseCtx.currentTime в момент старта
const noiseBuffers = new Map(); // src -> AudioBuffer (декодированный звук)

const ensureNoiseCtx = () => {
  if (noiseCtx) return noiseCtx;
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return null;
  noiseCtx = new Ctx();
  noiseGain = noiseCtx.createGain();
  noiseGain.gain.value = noiseVolumeValue;
  noiseGain.connect(noiseCtx.destination);
  return noiseCtx;
};

const applyNoiseVolume = () => {
  if (!noiseGain || !noiseCtx) return;
  // плавно, иначе ползунок громкости щёлкает
  noiseGain.gain.setTargetAtTime(noiseVolumeValue, noiseCtx.currentTime, 0.02);
};

// Файл качается один раз и декодируется в память — дальше луп бесплатный
const loadNoiseBuffer = async (src) => {
  const cached = noiseBuffers.get(src);
  if (cached) return cached;
  const res = await fetch(src);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const decoded = await ensureNoiseCtx().decodeAudioData(await res.arrayBuffer());
  noiseBuffers.set(src, decoded);
  return decoded;
};

const stopNoiseNode = () => {
  if (noiseNode) {
    try {
      noiseNode.stop();
    } catch {
      /* уже остановлен */
    }
    noiseNode.disconnect();
    noiseNode = null;
  }
  noisePlaying = false;
};

const playNoiseNode = (buffer, offset) => {
  stopNoiseNode();
  noiseNode = noiseCtx.createBufferSource();
  noiseNode.buffer = buffer;
  noiseNode.loop = true; // точный бесшовный луп по сэмплам
  noiseNode.connect(noiseGain);
  noiseStartedAt = noiseCtx.currentTime;
  noiseOffset = offset % buffer.duration;
  noiseNode.start(0, noiseOffset);
  noisePlaying = true;
};

const saveNoise = () => {
  try {
    localStorage.setItem(
      NOISE_KEY,
      JSON.stringify({
        volume: noiseVolumeValue,
        offAfter: Number(noiseOffAfter.value),
        playing: noisePlaying,
        src: noiseSrc,
      })
    );
  } catch {
    /* приватный режим — не критично */
  }
};

const fmtLeft = (ms) => {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(total / 60)}:${pad(total % 60)}`;
};

const renderNoise = () => {
  const playing = noisePlaying;
  noiseCard.classList.toggle("playing", playing);
  noiseIcon.textContent = playing ? "❚❚" : "▶";
  noiseLabel.textContent = playing ? "Пауза" : "Включить";
  noiseBtn.setAttribute(
    "aria-label",
    playing ? "Поставить шум на паузу" : "Включить шум"
  );
  noiseState.textContent = playing ? "играет" : "выключен";

  for (const btn of noiseSrcBtns) {
    const active = btn.dataset.src === noiseSrc;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", String(active));
  }

  const vol = noiseVolumeValue;
  noiseVolIcon.textContent = vol === 0 ? "🔇" : vol < 0.5 ? "🔉" : "🔊";
  noiseVolume.value = String(Math.round(vol * 100));

  if (playing && noiseStopAt) {
    noiseCountdown.textContent = `выключится через ${fmtLeft(noiseStopAt - Date.now())}`;
    noiseCountdown.classList.remove("hidden");
  } else {
    noiseCountdown.classList.add("hidden");
  }
};

// Смена звука: если играло — продолжаем играть уже новый,
// таймер автоотключения остаётся прежним (смена не продлевает сон)
const selectNoiseSrc = (src, { autoplay = false, save = true } = {}) => {
  if (!src) return;
  const wasPlaying = noisePlaying;
  if (src !== noiseSrc) {
    stopNoiseNode();
    noiseOffset = 0; // новый звук — с начала
  }
  noiseSrc = src;
  renderNoise();
  if (save) saveNoise();
  if (autoplay || wasPlaying) startNoise();
};

const armNoiseTimer = ({ force = false } = {}) => {
  // уже взведён — смена звука или пауза его не продлевают
  if (noiseStopAt && !force) return;
  const minutes = Number(noiseOffAfter.value);
  noiseStopAt = minutes > 0 ? Date.now() + minutes * 60000 : 0;
};

const startNoise = async () => {
  const ctx = ensureNoiseCtx();
  if (!ctx) {
    noiseState.textContent = "браузер не умеет Web Audio";
    return;
  }
  // браузер может держать контекст на паузе до действия пользователя
  if (ctx.state === "suspended") await ctx.resume();

  const src = noiseSrc;
  armNoiseTimer();
  renderNoise();

  let buffer;
  try {
    buffer = await loadNoiseBuffer(src);
  } catch {
    noiseStopAt = 0;
    noisePlaying = false;
    renderNoise();
    noiseState.textContent = "файл не загрузился";
    return;
  }
  if (noiseSrc !== src) return; // пока грузили — переключили звук

  applyNoiseVolume();
  playNoiseNode(buffer, noiseOffset);
  renderNoise();
  saveNoise();
};

const stopNoise = ({ keepTimer = false } = {}) => {
  if (noiseNode && noiseCtx) {
    const dur = noiseNode.buffer?.duration || 1;
    noiseOffset = (noiseOffset + (noiseCtx.currentTime - noiseStartedAt)) % dur;
  }
  stopNoiseNode();
  if (!keepTimer) noiseStopAt = 0;
  renderNoise();
  saveNoise();
};

noiseBtn.addEventListener("click", () => {
  if (noisePlaying) stopNoise();
  else startNoise();
});

for (const btn of noiseSrcBtns) {
  btn.addEventListener("click", () => {
    if (btn.dataset.src === noiseSrc) return;
    // если шум уже играет — переключаем на лету, без паузы
    selectNoiseSrc(btn.dataset.src, { autoplay: noisePlaying });
  });
}

noiseVolume.addEventListener("input", () => {
  noiseVolumeValue = Number(noiseVolume.value) / 100;
  applyNoiseVolume();
  renderNoise();
  saveNoise();
});

noiseOffAfter.addEventListener("change", () => {
  if (noisePlaying) armNoiseTimer({ force: true });
  else noiseStopAt = 0;
  renderNoise();
  saveNoise();
});

// Восстановление настроек + автоотключение
(() => {
  const vol = typeof noiseSettings.volume === "number" ? noiseSettings.volume : 0.6;
  noiseVolumeValue = Math.min(1, Math.max(0, vol));
  if (noiseSettings.offAfter !== undefined) noiseOffAfter.value = String(noiseSettings.offAfter);

  // выбранный звук запоминаем между запусками
  const saved = noiseSrcBtns.some((b) => b.dataset.src === noiseSettings.src)
    ? noiseSettings.src
    : DEFAULT_SRC;
  selectNoiseSrc(saved, { save: false });

  // Если шум играл до перезагрузки — возобновляем после первого касания
  if (noiseSettings.playing) {
    const resume = (ev) => {
      document.removeEventListener("pointerdown", resume);
      if (ev.target?.closest?.("#noise-card")) return; // клик по плееру обработает кнопка
      if (!noisePlaying) startNoise();
    };
    document.addEventListener("pointerdown", resume);
  }
})();

setInterval(() => {
  if (!noiseStopAt) return;
  // таймер не сбрасываем на паузе: иначе он теряется в момент
  // переключения звука, когда воспроизведение на миг прерывается
  if (Date.now() >= noiseStopAt) {
    stopNoise();
    saveNoise();
  }
  renderNoise();
}, 1000);
