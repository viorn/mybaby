import { beforeEach, describe, expect, test } from "bun:test";
import {
  AUTH_COOKIE,
  TOKEN_TTL_SECONDS,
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
} from "../src/auth";

const SECRET = "test-secret";

const requestWith = (headers: Record<string, string> = {}) =>
  new Request("http://localhost/", { headers });

describe("JWT", () => {
  test("подпись и проверка", () => {
    const token = signToken("lida", SECRET);
    expect(token.split(".")).toHaveLength(3);
    expect(verifyToken(token, SECRET)).toBe("lida");
  });

  test("неверный секрет — null", () => {
    expect(verifyToken(signToken("lida", SECRET), "other")).toBeNull();
  });

  test("испорченный токен — null", () => {
    const token = signToken("lida", SECRET);
    expect(verifyToken(`${token}x`, SECRET)).toBeNull();
    expect(verifyToken("a.b.c", SECRET)).toBeNull();
    expect(verifyToken("", SECRET)).toBeNull();
    expect(verifyToken("not-a-token", SECRET)).toBeNull();
  });

  test("просроченный токен — null", async () => {
    const realNow = Date.now;
    try {
      // подписываем «в прошлом»: exp истечёт через мгновение
      Date.now = () => realNow() - TOKEN_TTL_SECONDS * 1000 - 5000;
      const token = signToken("lida", SECRET);
      Date.now = realNow;
      expect(verifyToken(token, SECRET)).toBeNull();
    } finally {
      Date.now = realNow;
    }
  });

  test("подмена алгоритма в заголовке — null", () => {
    const token = signToken("lida", SECRET);
    const [h, p, s] = token.split(".");
    const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
    expect(verifyToken(`${header}.${p}.${s}`, SECRET)).toBeNull();
    expect(verifyToken(`${h}.${p}.${s}`, SECRET)).toBe("lida");
  });
});

describe("токен из запроса", () => {
  test("cookie", () => {
    expect(getTokenFromRequest(requestWith({ cookie: `foo=1; ${AUTH_COOKIE}=abc; bar=2` }))).toBe("abc");
  });

  test("Authorization: Bearer", () => {
    expect(getTokenFromRequest(requestWith({ authorization: "Bearer xyz" }))).toBe("xyz");
  });

  test("нет токена", () => {
    expect(getTokenFromRequest(requestWith())).toBeNull();
  });
});

describe("cookie", () => {
  test("HttpOnly и SameSite, Secure только по https", () => {
    expect(authCookie("t", false)).toContain("HttpOnly");
    expect(authCookie("t", false)).toContain("SameSite=Lax");
    expect(authCookie("t", false)).not.toContain("Secure");
    expect(authCookie("t", true)).toContain("Secure");
    expect(authCookie("t", false)).toContain(`Max-Age=${TOKEN_TTL_SECONDS}`);
    expect(clearAuthCookie(false)).toContain("Max-Age=0");
  });

  test("isSecureRequest учитывает x-forwarded-proto", () => {
    expect(isSecureRequest(new Request("http://x/"), new URL("http://x/"))).toBe(false);
    expect(isSecureRequest(new Request("https://x/"), new URL("https://x/"))).toBe(true);
    expect(
      isSecureRequest(requestWith({ "x-forwarded-proto": "https" }), new URL("http://x/"))
    ).toBe(true);
    expect(
      isSecureRequest(requestWith({ "x-forwarded-proto": "http" }), new URL("http://x/"))
    ).toBe(false);
  });
});

describe("пароль", () => {
  test("сравнение", () => {
    expect(verifyPassword("secret", "secret")).toBe(true);
    expect(verifyPassword("secret", "other")).toBe(false);
    expect(verifyPassword("", "secret")).toBe(false);
    expect(verifyPassword(42, "secret")).toBe(false);
  });
});

describe("ограничение попыток входа", () => {
  beforeEach(() => clearLoginFailures("1.2.3.4|lida"));

  test("после 5 неудач вход блокируется", () => {
    const key = "1.2.3.4|lida";
    for (let i = 0; i < 5; i++) {
      expect(allowLoginAttempt(key)).toBe(true);
      noteLoginFailure(key);
    }
    expect(allowLoginAttempt(key)).toBe(false);
    // другой ключ не затронут
    expect(allowLoginAttempt("1.2.3.4|papa")).toBe(true);
  });

  test("успешный вход сбрасывает счётчик", () => {
    const key = "1.2.3.4|lida";
    for (let i = 0; i < 3; i++) noteLoginFailure(key);
    clearLoginFailures(key);
    for (let i = 0; i < 5; i++) {
      expect(allowLoginAttempt(key)).toBe(true);
      noteLoginFailure(key);
    }
  });
});
