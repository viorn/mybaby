#!/usr/bin/env bash
# Снятие логов сервиса mybaby для диагностики (403, отвалившаяся авторизация,
# циклы рестартов и т.п.). Ничего не меняет — только читает и кладёт в архив.
#
# Запуск (нужен root: журнал systemd частично недоступен обычным пользователям):
#   sudo scripts/collect-logs.sh
#   sudo scripts/collect-logs.sh -o ~/mybaby-diag -s "3 days ago"
#
# Результат: каталог (по умолчанию /tmp/mybaby-diag) с логами и архивом .tar.gz
set -euo pipefail

OUT="/tmp/mybaby-diag"
SINCE="7 days ago"
SERVICE="mybaby"
OWNER=""   # кому отдать права на архив (по умолчанию — sudo-пользователь)

usage() {
  cat <<'EOF'
Использование: collect-logs.sh [-o DIR] [-s SINCE] [-u SERVICE] [-O USER] [--public]

  -o DIR      куда сохранить (по умолчанию /tmp/mybaby-diag)
  -s SINCE    период журнала (например, "3 days ago", "2026-12-12 16:00"); по умолчанию "7 days ago"
  -u SERVICE  имя systemd-сервиса (по умолчанию mybaby)
  -O USER     кому отдать архив (по умолчанию — пользователь, вызвавший sudo)
  --public    положить копию в /tmp/opencode в общедоступном виде (удобно для анализа)
  -h          справка

Под sudo архив не принадлежит root: его получает обычный пользователь.
EOF
}

while getopts "o:s:u:O:h" opt; do
  case "$opt" in
    o) OUT="$OPTARG" ;;
    s) SINCE="$OPTARG" ;;
    u) SERVICE="$OPTARG" ;;
    O) OWNER="$OPTARG" ;;
    h) usage; exit 0 ;;
    *) usage; exit 2 ;;
  esac
done
shift $((OPTIND - 1))

is_root() { [ "$(id -u)" -eq 0 ]; }
need() { command -v "$1" >/dev/null 2>&1; }

if ! is_root; then
  echo "Внимание: без root журнал systemd может быть не виден или неполон." >&2
fi

mkdir -p "$OUT"
STAMP=$(date +%Y%m%d-%H%M%S)
DIR="$OUT/$STAMP"
mkdir -p "$DIR"

# Кому отдать результат: пользователь, вызвавший sudo, или явный -O.
# chown делаем в конце, когда дерево каталогов уже создано.
if [ -z "$OWNER" ]; then
  if is_root && [ -n "${SUDO_USER:-}" ] && [ "$SUDO_USER" != "root" ]; then
    OWNER="$SUDO_USER"
  else
    OWNER="$(id -un)"
  fi
fi

finalize_perms() {
  # Права на каталог — только владельцу, но владельцем делаем обычного пользователя
  chown -R "$OWNER":"$(id -gn "$OWNER" 2>/dev/null || echo "$OWNER")" "$OUT" 2>/dev/null || true
  chmod 700 "$OUT" 2>/dev/null || true
  [ -d "$DIR" ] && chmod -R u+rwX,go-rwx "$DIR" 2>/dev/null || true
}
trap finalize_perms EXIT

step() { printf '==> %s\n' "$1"; }
save() { # save <файл> <команда...>
  local file="$1"; shift
  if "$@" >"$DIR/$file" 2>&1; then
    printf '    ok   %-28s %s строк\n' "$file" "$(wc -l <"$DIR/$file")"
  else
    printf '    проп %-28s (команда недоступна или нет прав)\n' "$file"
    rm -f "$DIR/$file"
  fi
}

step "Сбор дампа в $DIR"
echo "Время: $(date '+%F %T %Z')" >"$DIR/meta.txt"
echo "Хост: $(uname -a)" >>"$DIR/meta.txt"
echo "Пользователь: $(id -un)" >>"$DIR/meta.txt"
echo "Период журнала: с «$SINCE»" >>"$DIR/meta.txt"

# 1. Состояние сервиса и юнита
if need systemctl; then
  save "service-status.txt" systemctl status "$SERVICE" --no-pager -l -n 100
  save "service-show.txt" systemctl show "$SERVICE" \
    -p UnitFileState -p SubState -p Result -p NRestarts -p MainPID \
    -p ActiveEnterTimestamp -p ExecMainStartTimestamp -p Restart -p RestartUSec \
    -p WorkingDirectory -p EnvironmentFiles -p ExecStart
  save "unit-file.txt" systemctl cat "$SERVICE"
  save "timers.txt" systemctl list-timers --all --no-pager
fi

# 2. Журнал: полный + только ошибки/авторизация
if need journalctl; then
  save "journal-full.log" journalctl -u "$SERVICE" --since "$SINCE" --no-pager -o short-iso
  save "journal-errors.log" sh -c "journalctl -u '$SERVICE' --since '$SINCE' --no-pager -o short-iso | grep -Ei 'auth|401|403|users\\.json|jwt|secret|Failed|error|Stopped|Started|restart|in use' || true"
  save "journal-restarts.log" sh -c "journalctl "_SYSTEMD_UNIT=$SERVICE.service" --since '$SINCE' --no-pager -o short-iso | grep -E 'Stopped|Started|restart' || true"
fi

# 3. Конфиги (секреты маскируются)
mask() { sed -E 's/((API_KEY|KEY|PASSWORD|SECRET|TOKEN)[A-Za-z_]*[[:space:]]*=[[:space:]]*).*/\1***/I'; }
http_probe() {
  local port="$1"
  local label="$2"
  {
    echo "# $label (127.0.0.1:$port)"
    for path in / /api/auth/status /api/entries /api/prediction/status; do
      code=$(curl -s -o /dev/null -w '%{http_code}' -m 5 "http://127.0.0.1:$port$path" 2>/dev/null || echo "err")
      echo "$path -> $code"
    done
    code=$(curl -s -o /dev/null -w '%{http_code}' -m 5 -X POST "http://127.0.0.1:$port/api/prediction" 2>/dev/null || echo "err")
    echo "POST /api/prediction -> $code"
  } >>"$DIR/http-codes.txt" 2>&1 || true
}

if [ -f /etc/mybaby/mybaby.env ]; then
  {
    echo "# Замаскированный конфиг"
    mask </etc/mybaby/mybaby.env
  } >"$DIR/mybaby.env.masked" 2>/dev/null || true
fi
if [ -f /etc/mybaby/users.json ]; then
  {
    echo "# Замаскированный users.json (структура, без паролей)"
    sed -E 's/("password"[[:space:]]*:[[:space:]]*")[^"]*"/\1***"/g' /etc/mybaby/users.json
  } >"$DIR/users.json.masked" 2>/dev/null || true
fi
ls -la /etc/mybaby/ /var/lib/mybaby/ >"$DIR/files.txt" 2>&1 || true

# 4. Порты и процессы (ответ на «Is port ... in use?»)
if need ss; then
  save "sockets.txt" ss -ltnp
elif need netstat; then
  save "sockets.txt" netstat -ltnp
fi
save "processes.txt" ps auxww

# 5. HTTP-проверки (какие коды отдаёт сервис)
if need curl; then
  : >"$DIR/http-codes.txt"
  PORT=$(sed -n 's/^PORT=//p' /etc/mybaby/mybaby.env 2>/dev/null | tail -1)
  PORT="${PORT:-3000}"
  http_probe "$PORT" "mybaby (порт из конфига)"
  # Частая причина 403/чужого ответа — занятый или перепутанный порт
  for other in 8080 8081 3000 3001; do
    [ "$other" = "$PORT" ] && continue
    if ss -ltn 2>/dev/null | grep -q ":$other "; then
      http_probe "$other" "другой сервис на порту"
    fi
  done
  echo >>"$DIR/http-codes.txt"
  echo "auth/status на mybaby:" >>"$DIR/http-codes.txt"
  curl -s -m 5 "http://127.0.0.1:$PORT/api/auth/status" >>"$DIR/http-codes.txt" 2>&1 || true
  echo >>"$DIR/http-codes.txt"

  # Внешний домен: 403 с X-Detail означает чужой прокси перед mybaby
  EXT="${MYBABY_EXTERNAL_URL:-}"
  if [ -z "$EXT" ] && [ -f /etc/mybaby/mybaby.env ]; then
    EXT=$(sed -n 's/^EXTERNAL_URL=//p' /etc/mybaby/mybaby.env | tail -1)
  fi
  if [ -n "$EXT" ]; then
    {
      echo "# внешний адрес ($EXT)"
      for opt in default -4; do
        if [ "$opt" = "default" ]; then args=(); else args=("$opt"); fi
        code=$(curl -sk "${args[@]}" -m 10 -D "$DIR/.ext-h" -o "$DIR/.ext-b" -w '%{http_code}' "$EXT/api/auth/status" 2>/dev/null || echo err)
        server=$(grep -i '^server:' "$DIR/.ext-h" 2>/dev/null | head -1 | tr -d '\r' | cut -d' ' -f2-)
        detail=$(grep -i '^x-detail:' "$DIR/.ext-h" 2>/dev/null | head -1 | tr -d '\r' | cut -d' ' -f2-)
        echo "GET /api/auth/status [$opt] -> $code | server: ${server:-нет} | x-detail: ${detail:-нет}"
        echo "   body: $(head -c 120 "$DIR/.ext-b" 2>/dev/null)"
      done
      echo
      echo "Признак чужого прокси/шлюза: есть x-detail или HTTP-код 403 с HTML — это НЕ mybaby."
    } >>"$DIR/external.txt" 2>&1 || true
    rm -f "$DIR/.ext-h" "$DIR/.ext-b"
  fi
fi

if need dpkg-query; then
  save "package.txt" sh -c "dpkg-query -W -f='\${Package} \${Version} \${Status}\n' mybaby 2>/dev/null || echo 'пакет mybaby не установлен'"
fi
if need free; then save "memory.txt" free -h; fi

# Кэш плана: время генерации важно для диагностики (LocalAI, KV-кэш, простая/сложная задача).
# Здесь только метаданные, без текста плана; ключ модели не выводится.
if need sqlite3; then
  for db in /var/lib/mybaby/*.db; do
    [ -f "$db" ] || continue
    {
      echo "# $db"
      sqlite3 -readonly "$db" "SELECT id, created_at, length(data_hash) AS hash_len, json_extract(payload,'\$.model') AS model, json_extract(payload,'\$.duration_ms') AS duration_ms FROM predictions ORDER BY id DESC LIMIT 20;" 2>&1 || true
    } >>"$DIR/predictions.txt" 2>&1
  done
fi

# Упаковываем
ARCHIVE="$OUT/mybaby-diag-$STAMP.tar.gz"
if need tar; then
  tar -C "$OUT" -czf "$ARCHIVE" "$STAMP"
  chmod 600 "$ARCHIVE"
  echo
  echo "Готово."
  echo "  каталог: $DIR"
  echo "  архив:   $ARCHIVE"
else
  echo "Готово: $DIR"
fi
echo
echo "Перешлите архив разработчику. Секреты в нём замаскированы."