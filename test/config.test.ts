import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadJwtSecret, loadUsers, setJwtSecretCandidates, setUsersFileCandidates } from "../src/config";

const originalCwd = process.cwd();
let dir: string;

const write = (name: string, content: string) => writeFileSync(join(dir, name), content);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mybaby-config-"));
  process.chdir(dir);
  // Не даём тестам читать реальный /etc/mybaby
  setUsersFileCandidates([join(dir, "users.json")]);
  setJwtSecretCandidates([join(dir, ".mybaby-jwt-secret")]);
});

afterEach(() => {
  process.chdir(originalCwd);
  rmSync(dir, { recursive: true, force: true });
  setUsersFileCandidates(["/nonexistent/users.json"]);
  setJwtSecretCandidates(["/nonexistent/.mybaby-jwt-secret"]);
});

describe("loadUsers", () => {
  test("без users.json авторизация выключена", () => {
    expect(loadUsers()).toEqual({ enabled: false, file: null, users: [] });
  });

  test("пустой массив — выключена, но файл найден", () => {
    write("users.json", "[]");
    const config = loadUsers();
    expect(config.enabled).toBe(false);
    expect(config.file).toBe(join(dir, "users.json"));
  });

  test("валидный конфиг", () => {
    write(
      "users.json",
      JSON.stringify([
        { login: "lida", password: "p1", db: "sleep-lida.db" },
        { login: "papa", password: "p2", db: "/tmp/abs-sleep.db" },
      ])
    );
    const config = loadUsers();
    expect(config.enabled).toBe(true);
    expect(config.users.map((u) => u.login)).toEqual(["lida", "papa"]);
    expect(config.users[0].dbPath).toBe(join(dir, "sleep-lida.db"));
    expect(config.users[1].dbPath).toBe("/tmp/abs-sleep.db");
  });

  test("невалидный JSON — ошибка", () => {
    write("users.json", "{oops");
    expect(() => loadUsers()).toThrow("users.json");
  });

  test("обязательные поля", () => {
    write("users.json", JSON.stringify([{ login: "", password: "p", db: "a.db" }]));
    expect(() => loadUsers()).toThrow('"login"');

    write("users.json", JSON.stringify([{ login: "a", password: "", db: "a.db" }]));
    expect(() => loadUsers()).toThrow('"password"');

    write("users.json", JSON.stringify([{ login: "a", password: "p", db: "" }]));
    expect(() => loadUsers()).toThrow('"db"');
  });

  test("дубликаты логинов и баз", () => {
    write(
      "users.json",
      JSON.stringify([
        { login: "lida", password: "p", db: "a.db" },
        { login: "lida", password: "p", db: "b.db" },
      ])
    );
    expect(() => loadUsers()).toThrow("указан дважды");

    write(
      "users.json",
      JSON.stringify([
        { login: "lida", password: "p", db: "a.db" },
        { login: "papa", password: "p", db: "a.db" },
      ])
    );
    expect(() => loadUsers()).toThrow("указана дважды");
  });

  test("переводы строк в логине запрещены", () => {
    write("users.json", JSON.stringify([{ login: "lida\nx", password: "p", db: "a.db" }]));
    expect(() => loadUsers()).toThrow("недопустимые символы");
  });
});

describe("loadJwtSecret", () => {
  test("создаётся один раз и переживает повторный вызов", () => {
    const first = loadJwtSecret();
    expect(first.length).toBe(64);
    expect(loadJwtSecret()).toBe(first);
    expect(readFileSync(join(dir, ".mybaby-jwt-secret"), "utf8").trim()).toBe(first);
  });

  test("не подменяет пустой файл секрета новым без нужды", () => {
    write(".mybaby-jwt-secret", "\n");
    const secret = loadJwtSecret();
    expect(secret.length).toBe(64);
    expect(readFileSync(join(dir, ".mybaby-jwt-secret"), "utf8").trim()).toBe(secret);
  });

  test("если основной путь недоступен, пишет в запасной", () => {
    setJwtSecretCandidates(["/proc/no-such-dir/secret", join(dir, "fallback-secret")]);
    const secret = loadJwtSecret();
    expect(secret.length).toBe(64);
    expect(readFileSync(join(dir, "fallback-secret"), "utf8").trim()).toBe(secret);
    // повторный запуск читает тот же секрет
    expect(loadJwtSecret()).toBe(secret);
  });
});
