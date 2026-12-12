import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export const AUTH_COOKIE = "mybaby_token";
export const TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 дней

const b64url = (value: string | Buffer) => Buffer.from(value).toString("base64url");
const signData = (data: string, secret: string) =>
  createHmac("sha256", secret).update(data).digest("base64url");

// ---------- JWT (HS256) ----------
export const signToken = (login: string, secret: string): string => {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = b64url(
    JSON.stringify({ sub: login, iat: now, exp: now + TOKEN_TTL_SECONDS })
  );
  const data = `${header}.${payload}`;
  return `${data}.${signData(data, secret)}`;
};

export const verifyToken = (token: string, secret: string): string | null => {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const [headerPart, payloadPart, signaturePart] = parts;

    const header = JSON.parse(Buffer.from(headerPart, "base64url").toString("utf8"));
    if (header?.alg !== "HS256" || header?.typ !== "JWT") return null;

    const expected = Buffer.from(signData(`${headerPart}.${payloadPart}`, secret));
    const actual = Buffer.from(signaturePart);
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;

    const payload = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8"));
    if (typeof payload?.sub !== "string" || !payload.sub) return null;
    if (typeof payload?.exp !== "number" || payload.exp <= Math.floor(Date.now() / 1000)) return null;

    return payload.sub;
  } catch {
    return null;
  }
};

// ---------- cookie ----------
const parseCookies = (header: string | null): Map<string, string> => {
  const cookies = new Map<string, string>();
  if (!header) return cookies;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const name = part.slice(0, eq).trim();
    if (!name) continue;
    cookies.set(name, part.slice(eq + 1).trim());
  }
  return cookies;
};

export const getTokenFromRequest = (req: Request): string | null => {
  const cookieToken = parseCookies(req.headers.get("cookie")).get(AUTH_COOKIE);
  if (cookieToken) return cookieToken;

  // Удобно для curl/CLI; фронтенд использует cookie
  const auth = req.headers.get("authorization");
  const match = auth?.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
};

export const isSecureRequest = (req: Request, url: URL): boolean => {
  if (url.protocol === "https:") return true;
  const forwarded = req.headers.get("x-forwarded-proto");
  return forwarded?.split(",")[0]?.trim().toLowerCase() === "https";
};

export const authCookie = (token: string, secure: boolean): string =>
  `${AUTH_COOKIE}=${token}; Max-Age=${TOKEN_TTL_SECONDS}; Path=/; HttpOnly; SameSite=Lax${
    secure ? "; Secure" : ""
  }`;

export const clearAuthCookie = (secure: boolean): string =>
  `${AUTH_COOKIE}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;

// ---------- пароль ----------
const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest();

// Сравниваем хеши одинаковой длины: не утекает ни содержимое, ни длина пароля
export const verifyPassword = (provided: unknown, expected: string): boolean => {
  if (typeof provided !== "string") return false;
  return timingSafeEqual(sha256(provided), sha256(expected));
};

// ---------- ограничение попыток входа ----------
const WINDOW_MS = 60_000;
const MAX_ATTEMPTS = 5;
const attempts = new Map<string, { count: number; resetAt: number }>();

const cleanupAttempts = (now: number) => {
  if (attempts.size < 1000) return;
  for (const [key, value] of attempts) {
    if (value.resetAt <= now) attempts.delete(key);
  }
};

export const allowLoginAttempt = (key: string): boolean => {
  const now = Date.now();
  cleanupAttempts(now);
  const attempt = attempts.get(key);
  if (!attempt || attempt.resetAt <= now) return true;
  return attempt.count < MAX_ATTEMPTS;
};

export const noteLoginFailure = (key: string) => {
  const now = Date.now();
  const attempt = attempts.get(key);
  if (!attempt || attempt.resetAt <= now) {
    attempts.set(key, { count: 1, resetAt: now + WINDOW_MS });
    return;
  }
  attempt.count += 1;
};

export const clearLoginFailures = (key: string) => attempts.delete(key);