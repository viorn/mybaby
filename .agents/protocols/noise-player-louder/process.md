# Процесс: громкость плеера шумов

## 2026-12-18

1. `git status --short && git pull --ff-only` — подтянуты свежие правки
   (в т.ч. AGENTS.md, тесты, `src/ai*.ts`, `src/auth.ts`, `src/config.ts`).
   Версия в `package.json` стала `2.7.0`.
2. Найдена логика плеера: `public/app.js` (Web Audio, GainNode,
   `noiseVolumeValue = 0.6`), `public/index.html` (ползунок 0..100),
   файлы `public/white_noise.mp3` и `public/womb.mp3`, встраиваются в бинарь
   через `import ... with { type: "file" }` в `src/server.ts`.
3. Замеры `ffmpeg volumedetect`/`ebur128` до правки:
   - `public/white_noise.mp3`: mean -28.4 dB, max -13.4 dB, I -25.3 LUFS.
   - `public/womb.mp3`: mean -17.3 dB, max -6.5 dB, I -34.7 LUFS;
     highpass 200 Гц → mean -40.5 dB (почти всё < 100 Гц).
   - Длинные исходники `white_noise.mp3` / `womb.mp3` в корне:
     те же уровни (-28.6 / -16.9 dB mean).
4. Проверено: `public/sw.js` ничего не кэширует; `src/server.ts` отдаёт
   mp3 с `cache-control: public, max-age=86400`.
5. Подобраны параметры ffmpeg (черновики в `/tmp/wn/`), финальные файлы
   пересобраны из исходников в корне:
   - белый шум: `volume=11dB` на head/tail перед `amix` → -14.3 LUFS,
     true peak -2.9 dBFS, mean -17.4 dB.
   - «утроба»: после `amix` → `asplit`, низ +6 dB, >200 Гц +23 dB,
     `amix normalize=0`, `alimiter=limit=0.6`, `volume=-3dB`
     → -17.3 LUFS, true peak -0.3 dBFS, mean -11.0 dB, hp=400 mean -20.3 dB.
   Записаны в `public/white_noise.mp3`, `public/womb.mp3`
   (размеры и длительности не изменились: 960513 / 1920565 байт,
   120.03 / 240.04 с).
6. Обновлены команды пересборки и пояснение про громкость в `README.md`.
7. Версия поднята: `package.json` 2.7.0 → 2.7.1 (fix-изменение).
8. Сборка бинаря `bun run build` — успешно (bundle 18 modules, compile ok),
   обновлён `./mybaby`.
