import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { isAbsolute, join, resolve } from "node:path";

export type UserConfig = {
  login: string;
  password: string;
  dbPath: string;
};

export type UsersConfig = {
  enabled: boolean;
  file: string | null;
  users: UserConfig[];
};

// Без переменных окружения: файл ищется в рабочей директории, затем в /etc (для deb).
// Меняется только в тестах, чтобы не трогать реальный /etc/mybaby.
export let USERS_FILE_CANDIDATES = [
  join(process.cwd(), "users.json"),
  "/etc/mybaby/users.json",
];

export const setUsersFileCandidates = (candidates: string[]) => {
  USERS_FILE_CANDIDATES = candidates;
};

const fail = (message: string): never => {
  throw new Error(`users.json: ${message}`);
};

const parseUsers = (file: string): UserConfig[] => {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    fail(`не удалось прочитать JSON (${file}): ${(e as Error).message}`);
  }

  if (!Array.isArray(raw)) fail(`ожидается массив пользователей (${file})`);
  const list = raw as unknown[];
  if (list.length === 0) return [];

  const logins = new Set<string>();
  const dbPaths = new Set<string>();
  const users: UserConfig[] = [];

  for (const [i, item] of list.entries()) {
    const where = `элемент ${i + 1}`;
    if (!item || typeof item !== "object" || Array.isArray(item)) fail(`${where}: ожидается объект`);

    const obj = item as Record<string, unknown>;
    const login = typeof obj.login === "string" ? obj.login.trim() : "";
    const password = typeof obj.password === "string" ? obj.password : "";
    const db = typeof obj.db === "string" ? obj.db.trim() : "";

    if (!login) fail(`${where}: поле "login" обязательно`);
    if (!password) fail(`${where}: поле "password" обязательно`);
    if (!db) fail(`${where}: поле "db" обязательно`);
    if (/[\r\n\0]/.test(login) || /[\0]/.test(password) || /[\0]/.test(db))
      fail(`${where}: недопустимые символы`);

    if (logins.has(login)) fail(`логин "${login}" указан дважды`);
    logins.add(login);

    const dbPath = isAbsolute(db) ? resolve(db) : resolve(process.cwd(), db);
    if (dbPaths.has(dbPath)) fail(`база "${dbPath}" указана дважды`);
    dbPaths.add(dbPath);

    users.push({ login, password, dbPath });
  }

  return users;
};

export const loadUsers = (): UsersConfig => {
  const file = USERS_FILE_CANDIDATES.find((candidate) => existsSync(candidate)) ?? null;
  if (!file) return { enabled: false, file: null, users: [] };

  const users = parseUsers(file);
  return { enabled: users.length > 0, file, users };
};

// Секрет JWT создаётся один раз и переживает перезапуск сервера.
// Отдельной настройки нет: файл лежит рядом с базой.
export let JWT_SECRET_CANDIDATES = [join(process.cwd(), ".mybaby-jwt-secret")];

// Для тестов
export const setJwtSecretCandidates = (paths: string[]) => {
  JWT_SECRET_CANDIDATES = paths;
};

export const loadJwtSecret = (): string => {
  const [secretPath, ...fallbacks] = JWT_SECRET_CANDIDATES;

  // 1. Уже существующий секрет — пробуем по порядку
  for (const candidate of [secretPath, ...fallbacks]) {
    try {
      if (!existsSync(candidate)) continue;
      const secret = readFileSync(candidate, "utf8").trim();
      if (secret) return secret;
    } catch {
      /* файл недоступен — пробуем следующий */
    }
  }

  const secret = randomBytes(32).toString("hex");

  try {
    writeFileSync(secretPath, `${secret}\n`, { mode: 0o600 });
    try {
      chmodSync(secretPath, 0o600);
    } catch {
      /* права уже заданы при создании */
    }
    return secret;
  } catch (e) {
    // Нет прав записи в рабочую директорию: не падаем (иначе сервис не
    // запустится и вход «отвалится»), а пробуем запасные пути.
    console.warn(
      `[auth] не удалось сохранить секрет JWT в ${secretPath}: ${(e as Error).message} — пробую запасные пути`
    );
  }

  for (const candidate of fallbacks) {
    try {
      writeFileSync(candidate, `${secret}\n`, { mode: 0o600 });
      try {
        chmodSync(candidate, 0o600);
      } catch {
        /* не критично */
      }
      return secret;
    } catch {
      /* пробуем следующий */
    }
  }

  console.warn("[auth] секрет JWT не сохранён на диск: сессии сбросятся при перезапуске");
  return secret;
};