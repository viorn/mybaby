// Service worker нужен, чтобы Chrome считал приложение устанавливаемым
// (отдельное окно без адресной строки).
// Кэша нет намеренно: приложение локальное, после обновления бинаря
// должна сразу открываться новая версия. Обработчик fetch только
// регистрируется и ничего не перехватывает — все запросы идут в сеть как обычно.
self.addEventListener("install", () => self.skipWaiting());

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("fetch", () => {
  // намеренно пусто: respondWith не вызывается → запрос обслуживает сеть
});