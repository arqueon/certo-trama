#!/usr/bin/env bash
# Ciclo de vida de worktrees paralelos en Orca con puertos únicos.
#
# Parametrizado al inicio: para reutilizarlo en otro proyecto (p. ej. certo-trama)
# basta cambiar PROJECT_NAME y los rangos (o exportarlos como variables ORCA_*).
#
# - setup NO instala dependencias: solo calcula puertos deterministas por
#   ORCA_WORKSPACE_NAME (o basename del worktree) y escribe .orca-worktree.env.
#   Es idempotente: si el archivo ya es válido para este nombre, lo conserva.
# - Los comandos dev-*/test-* instalan dependencias solo si faltan (bajo demanda).
# - La reserva de puertos se serializa con flock en el directorio común de git
#   (compartido por todos los worktrees); arranques por servicio, con lock propio.
# - archive solo detiene procesos que este script inició: el registro guarda
#   pid, starttime, pgid, sid y un token de entorno, y todo se verifica antes de
#   matar; nunca hace pkill por nombre o ruta.
set -euo pipefail

# ---- Parámetros del proyecto (únicos valores a cambiar al reutilizar) ----
PROJECT_NAME="${ORCA_PROJECT_NAME:-certo-trama}"
FE_PORT_MIN="${ORCA_FE_PORT_MIN:-3500}"   # frontend Nuxt
FE_PORT_MAX="${ORCA_FE_PORT_MAX:-3599}"
BE_PORT_MIN="${ORCA_BE_PORT_MIN:-1600}"   # backend Strapi
BE_PORT_MAX="${ORCA_BE_PORT_MAX:-1699}"
FRONTEND_DIR="${ORCA_FRONTEND_DIR:-src/frontend}"  # gestor: pnpm (pnpm-lock.yaml)
BACKEND_DIR="${ORCA_BACKEND_DIR:-src/backend}"     # gestor: npm (package-lock.json)
# --------------------------------------------------------------------------

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="$ROOT/.orca-worktree.env"
PID_FE="$ROOT/.orca-worktree-frontend.pid"
PID_BE="$ROOT/.orca-worktree-backend.pid"
# Lock compartido por todos los worktrees del repo (directorio común de git).
GIT_COMMON="$(git -C "$ROOT" rev-parse --path-format=absolute --git-common-dir 2>/dev/null || echo "$ROOT")"
PORT_LOCK="$GIT_COMMON/orca-worktree-ports.lock"

# Puerto determinista dentro de [min,max] a partir de una semilla. Si está
# ocupado (bind) o reservado por otro worktree del mismo repo, prueba el siguiente.
pick_port() {
  python3 - "$1" "$2" "$3" "$ROOT" "$4" <<'PY'
import hashlib, os, re, socket, subprocess, sys
seed, pmin, pmax, root, key = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), sys.argv[4], sys.argv[5]
span = pmax - pmin + 1
claimed = set()
try:
    out = subprocess.run(["git", "-C", root, "worktree", "list", "--porcelain"],
                         capture_output=True, text=True, check=True).stdout
    for line in out.splitlines():
        if not line.startswith("worktree "):
            continue
        path = line[9:]
        if os.path.realpath(path) == os.path.realpath(root):
            continue
        try:
            txt = open(os.path.join(path, ".orca-worktree.env")).read()
        except OSError:
            continue
        # Formato estricto y una sola aparición por clave; si no, el archivo se
        # rechaza (ese worktree regenerará el suyo al validarlo).
        keys = ("ORCA_WORKSPACE_NAME", "ORCA_FRONTEND_PORT", "ORCA_BACKEND_PORT")
        seen = {}
        ok = len(txt.splitlines()) <= 10
        for ln in txt.splitlines():
            m = re.fullmatch(r'(%s)="([A-Za-z0-9._-]*)"' % "|".join(keys), ln)
            if not m or m.group(1) in seen:
                ok = False
                break
            seen[m.group(1)] = m.group(2)
        if ok and key in seen and seen[key].isdigit():
            claimed.add(int(seen[key]))
except Exception:
    pass
start = int(hashlib.sha256(seed.encode()).hexdigest()[:8], 16) % span
for i in range(span):
    port = pmin + (start + i) % span
    if port in claimed:
        continue
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            s.bind(("127.0.0.1", port))
        except OSError:
            continue
    print(port)
    sys.exit(0)
sys.exit("Sin puerto libre en %d-%d" % (pmin, pmax))
PY
}

in_range() { # valor min max
  [[ "$1" =~ ^[0-9]+$ ]] && [ "$1" -ge "$2" ] && [ "$1" -le "$3" ]
}

# Nombre del workspace (saneado) para este worktree.
workspace_name() {
  local n="${ORCA_WORKSPACE_NAME:-$(basename "$ROOT")}"
  printf '%s' "$n" | tr -c 'A-Za-z0-9._-' '_'
}

# Lee .orca-worktree.env como DATOS (sin source) y valida nombre y rangos.
# Deja ENV_WS / ENV_FE / ENV_BE. Uso: env_is_valid <nombre-esperado>
ENV_WS="" ENV_FE="" ENV_BE=""
env_is_valid() {
  local name="$1" line n=0 s_ws=0 s_fe=0 s_be=0
  ENV_WS="" ENV_FE="" ENV_BE=""
  [ -f "$ENV_FILE" ] && [ ! -L "$ENV_FILE" ] || return 1
  while IFS= read -r line || [ -n "$line" ]; do
    n=$((n+1)); [ "$n" -le 10 ] || return 1
    if [[ "$line" =~ ^(ORCA_WORKSPACE_NAME|ORCA_FRONTEND_PORT|ORCA_BACKEND_PORT)=\"([A-Za-z0-9._-]*)\"$ ]]; then
      case "${BASH_REMATCH[1]}" in
        ORCA_WORKSPACE_NAME) s_ws=$((s_ws+1)); ENV_WS="${BASH_REMATCH[2]}" ;;
        ORCA_FRONTEND_PORT) s_fe=$((s_fe+1)); ENV_FE="${BASH_REMATCH[2]}" ;;
        ORCA_BACKEND_PORT) s_be=$((s_be+1)); ENV_BE="${BASH_REMATCH[2]}" ;;
      esac
    else
      return 1
    fi
  done < "$ENV_FILE"
  # Exactamente una aparición por clave.
  [ "$s_ws" -eq 1 ] && [ "$s_fe" -eq 1 ] && [ "$s_be" -eq 1 ] || return 1
  [ -n "$ENV_WS" ] && [ "$ENV_WS" = "$name" ] \
    && in_range "$ENV_FE" "$FE_PORT_MIN" "$FE_PORT_MAX" \
    && in_range "$ENV_BE" "$BE_PORT_MIN" "$BE_PORT_MAX"
}

# Valida el archivo (o lo regenera con setup) y expone ORCA_* como variables.
load_env() {
  local name; name="$(workspace_name)"
  env_is_valid "$name" || { bash "$0" setup >/dev/null; env_is_valid "$name" \
    || { echo "No se pudo obtener un .orca-worktree.env válido." >&2; exit 1; }; }
  ORCA_WORKSPACE_NAME="$ENV_WS"; ORCA_FRONTEND_PORT="$ENV_FE"; ORCA_BACKEND_PORT="$ENV_BE"
}

proc_start() { # starttime (campo 22 de /proc/PID/stat); vacío si no existe
  local s
  s="$(cat "/proc/$1/stat" 2>/dev/null)" || return 0
  s="${s##*) }"
  local -a f; read -ra f <<< "$s"
  echo "${f[19]}"
}

group_alive() { # pgid: ¿queda algún proceso vivo (no zombi) en el grupo?
  ps -eo pgid=,stat= 2>/dev/null | awk -v g="$1" '$1==g && $2 !~ /^Z/ {f=1} END{exit !f}'
}

pid_info() { # pid → "pgid sid"
  ps -o pgid=,sid= -p "$1" 2>/dev/null | awk '{print $1, $2}'
}

is_token() { [[ "${1:-}" =~ ^[0-9a-f]{32}$ ]]; }

has_token() { # pid token: el entorno inicial del proceso contiene el token literal
  is_token "$2" || return 1
  grep -zFxq -- "ORCA_WORKTREE_TOKEN=$2" "/proc/$1/environ" 2>/dev/null
}

group_pids() { # pgid: pids vivos (no zombis) del grupo
  ps -eo pid=,pgid=,stat= 2>/dev/null | awk -v g="$1" '$2==g && $3 !~ /^Z/ {print $1}'
}

# Todos los procesos vivos del grupo llevan el token (propiedad verificable).
group_all_token() { # pgid token
  local p any=0
  for p in $(group_pids "$1"); do any=1; has_token "$p" "$2" || return 1; done
  [ "$any" -eq 1 ]
}

# TERM, luego KILL, sobre el grupo. 0 si no queda ningún proceso vivo.
kill_group() { # pgid
  kill -TERM -- "-$1" 2>/dev/null || true
  for _ in $(seq 1 20); do group_alive "$1" || return 0; sleep 0.25; done
  kill -KILL -- "-$1" 2>/dev/null || true
  for _ in $(seq 1 10); do group_alive "$1" || return 0; sleep 0.2; done
  ! group_alive "$1"
}

# Registro: "pid starttime pgid sid token". El proceso lo lanza este script con
# setsid (lidera su grupo y sesión) y un token en su entorno.
registered_alive() { # pidfile → 0 si el registro describe un proceso vivo nuestro
  local pid start pgid sid tok extra
  [ -f "$1" ] && read -r pid start pgid sid tok extra < "$1" 2>/dev/null || return 1
  [[ "${pid:-}" =~ ^[0-9]+$ ]] && [ -n "${start:-}" ] && [ "$(proc_start "$pid")" = "$start" ]
}

# Ejecuta un comando en su propio grupo/sesión; la comprobación, el arranque y
# el registro están serializados por un lock por servicio.
run_registered() { # pidfile cmd...
  local pidfile="$1"; shift
  local lock="${pidfile%.pid}.lock" lockfd
  exec {lockfd}>"$lock"
  flock "$lockfd"
  if registered_alive "$pidfile"; then
    read -r opid _ < "$pidfile"
    echo "Ya hay un proceso registrado en $(basename "$pidfile") (pid $opid). Ejecuta 'archive' primero." >&2
    exit 1
  fi
  local tok; tok="$(head -c16 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  is_token "$tok" || { echo "Token inválido generado; abortado." >&2; exit 1; }
  ORCA_WORKTREE_TOKEN="$tok" setsid "$@" {lockfd}>&- &
  local pid=$!
  # Espera a que setsid haya creado la sesión (el pid pasa a liderar grupo y sesión).
  for _ in $(seq 1 50); do [ "$(pid_info "$pid")" = "$pid $pid" ] && break; sleep 0.1; done
  if [ "$(pid_info "$pid")" != "$pid $pid" ]; then
    kill -TERM "$pid" 2>/dev/null || true
    echo "No se pudo crear grupo/sesión propios para el proceso; abortado." >&2
    exit 1
  fi
  local st; st="$(proc_start "$pid")"
  local rec="$pid $st $pid $pid $tok"
  echo "$rec" > "$pidfile"
  flock -u "$lockfd"; exec {lockfd}>&-
  trap 'kill -TERM -- "-$pid" 2>/dev/null || true' INT TERM
  trap '
    exec {lockfd}>"$lock"; flock "$lockfd"
    if [ "$(cat "$pidfile" 2>/dev/null)" = "$rec" ]; then
      if kill_group "$pid"; then rm -f "$pidfile"
      else echo "AVISO: quedan procesos vivos en el grupo $pid; registro conservado." >&2; fi
    fi
    exec {lockfd}>&-' EXIT
  local rc=0
  wait "$pid" || rc=$?
  # Si la señal interrumpió wait, espera a que el proceso termine de verdad.
  while kill -0 "$pid" 2>/dev/null; do wait "$pid" 2>/dev/null || sleep 0.2; done
  exit "$rc"
}

# Detiene solo el proceso (y su grupo) registrado, tras comprobar propiedad.
stop_registered() { # pidfile etiqueta
  local pidfile="$1" label="$2" pid start pgid sid tok extra
  local lockfd; exec {lockfd}>"${pidfile%.pid}.lock"; flock "$lockfd"
  if [ ! -f "$pidfile" ]; then exec {lockfd}>&-; return 0; fi
  if ! read -r pid start pgid sid tok extra < "$pidfile" 2>/dev/null \
     || ! [[ "${pid:-}" =~ ^[0-9]+$ && "${pgid:-}" =~ ^[0-9]+$ && "${sid:-}" =~ ^[0-9]+$ ]] \
     || [ -z "${start:-}" ] || [ -z "${tok:-}" ] || [ -n "${extra:-}" ]; then
    echo "Registro de $label inconsistente: no se mata nada."
    rm -f "$pidfile"; exec {lockfd}>&-; return 0
  fi
  if [ "$(proc_start "$pid")" != "$start" ]; then
    # El líder ya no existe: si quedan descendientes en el grupo, solo se actúa
    # cuando TODOS llevan el token de este lanzamiento.
    if [ "$pgid" = "$pid" ] && group_alive "$pgid"; then
      if group_all_token "$pgid" "$tok" && kill_group "$pgid"; then
        echo "Detenidos descendientes huérfanos de $label (grupo $pgid)."
        rm -f "$pidfile"; exec {lockfd}>&-; return 0
      fi
      echo "ERROR: quedan procesos vivos en el grupo de $label (pgid $pgid) no verificables o inmortales; registro conservado." >&2
      exec {lockfd}>&-; return 1
    fi
    echo "Registro de $label obsoleto (el proceso ya no existe): no se mata nada."
    rm -f "$pidfile"; exec {lockfd}>&-; return 0
  fi
  # Propiedad: el pid debe liderar su grupo y su sesión (creados por setsid) y
  # llevar el token de este lanzamiento.
  if [ "$pgid" != "$pid" ] || [ "$sid" != "$pid" ] \
     || [ "$(pid_info "$pid")" != "$pid $pid" ] || ! has_token "$pid" "$tok"; then
    echo "El pid $pid de $label no es un lanzamiento propio verificable: no se mata nada."
    rm -f "$pidfile"; exec {lockfd}>&-; return 0
  fi
  if ! kill_group "$pgid"; then
    echo "ERROR: quedan procesos vivos en el grupo de $label (pgid $pgid); registro conservado." >&2
    exec {lockfd}>&-; return 1
  fi
  echo "Detenido $label (grupo $pgid, sin procesos vivos)."
  rm -f "$pidfile"; exec {lockfd}>&-
}

require_deps_npm() { [ -d "$ROOT/$BACKEND_DIR/node_modules" ] || npm --prefix "$ROOT/$BACKEND_DIR" ci; }
require_deps_pnpm() { [ -d "$ROOT/$FRONTEND_DIR/node_modules" ] || pnpm --dir "$ROOT/$FRONTEND_DIR" install --frozen-lockfile; }

cmd="${1:-setup}"
case "$cmd" in
  setup)
    cd "$ROOT"
    name="$(workspace_name)"
    tmp=""
    trap '[ -z "$tmp" ] || rm -f "$tmp"' EXIT
    # Validación, selección y escritura bajo un lock común a todos los worktrees.
    exec 9>"$PORT_LOCK"
    flock 9
    if env_is_valid "$name"; then
      echo "$PROJECT_NAME ya preparado ($name) — Frontend :$ENV_FE · Backend :$ENV_BE"
      exit 0
    fi
    fe="$(pick_port "$name:fe" "$FE_PORT_MIN" "$FE_PORT_MAX" ORCA_FRONTEND_PORT)"
    be="$(pick_port "$name:be" "$BE_PORT_MIN" "$BE_PORT_MAX" ORCA_BACKEND_PORT)"
    tmp="$(mktemp "$ROOT/.orca-worktree.env.XXXXXX")"
    printf 'ORCA_WORKSPACE_NAME="%s"\nORCA_FRONTEND_PORT="%s"\nORCA_BACKEND_PORT="%s"\n' "$name" "$fe" "$be" > "$tmp"
    mv "$tmp" "$ENV_FILE"; tmp=""
    echo "$PROJECT_NAME preparado ($name) — Frontend :$fe · Backend :$be"
    ;;

  info)
    cd "$ROOT"
    load_env
    cat <<EOF
============================================================
$PROJECT_NAME — worktree: $ORCA_WORKSPACE_NAME
  Frontend Nuxt  reservado: http://127.0.0.1:$ORCA_FRONTEND_PORT  (rango $FE_PORT_MIN-$FE_PORT_MAX)
  Backend Strapi reservado: http://127.0.0.1:$ORCA_BACKEND_PORT  (rango $BE_PORT_MIN-$BE_PORT_MAX)

Comandos (instalan dependencias solo si faltan):
  bash scripts/orca-worktree.sh dev-backend    # Strapi develop
  bash scripts/orca-worktree.sh dev-frontend   # Nuxt dev
  bash scripts/orca-worktree.sh test-backend   # Jest ($BACKEND_DIR)
  bash scripts/orca-worktree.sh test-frontend  # Vitest ($FRONTEND_DIR)
  bash scripts/orca-worktree.sh archive        # detiene solo lo que inició este script
============================================================
EOF
    ;;

  dev-backend)
    cd "$ROOT"
    load_env
    require_deps_npm
    echo "Iniciando Strapi en http://127.0.0.1:$ORCA_BACKEND_PORT (frontend esperado en :$ORCA_FRONTEND_PORT) ..."
    export HOST=127.0.0.1 PORT="$ORCA_BACKEND_PORT" \
      PUBLIC_URL="http://127.0.0.1:$ORCA_BACKEND_PORT" \
      FRONTEND_URL="http://127.0.0.1:$ORCA_FRONTEND_PORT" \
      CORS_ALLOWED_ORIGINS="http://127.0.0.1:$ORCA_FRONTEND_PORT,http://localhost:$ORCA_FRONTEND_PORT"
    run_registered "$PID_BE" npm --prefix "$ROOT/$BACKEND_DIR" run develop
    ;;

  dev-frontend)
    cd "$ROOT"
    load_env
    require_deps_pnpm
    echo "Iniciando Nuxt en http://127.0.0.1:$ORCA_FRONTEND_PORT (API en :$ORCA_BACKEND_PORT) ..."
    export NUXT_PORT="$ORCA_FRONTEND_PORT" PORT="$ORCA_FRONTEND_PORT" \
      NUXT_PUBLIC_API_URL="http://127.0.0.1:$ORCA_BACKEND_PORT" \
      NUXT_PUBLIC_WEBSITE_URL="http://127.0.0.1:$ORCA_FRONTEND_PORT"
    run_registered "$PID_FE" pnpm --dir "$ROOT/$FRONTEND_DIR" run dev --host 127.0.0.1 --port "$ORCA_FRONTEND_PORT"
    ;;

  test-backend)
    cd "$ROOT"
    require_deps_npm
    exec npm --prefix "$ROOT/$BACKEND_DIR" test
    ;;

  test-frontend)
    cd "$ROOT"
    require_deps_pnpm
    exec pnpm --dir "$ROOT/$FRONTEND_DIR" run test:unit
    ;;

  archive)
    rc=0
    stop_registered "$PID_FE" frontend || rc=1
    stop_registered "$PID_BE" backend || rc=1
    exec 9>"$PORT_LOCK"; flock 9
    rm -f "$ENV_FILE" "$ROOT"/.orca-worktree.env.*
    exec 9>&-
    # Los .lock se conservan (estables mientras viva el worktree; ignorados por git).
    if [ "$rc" -eq 0 ]; then
      echo "Worktree limpiado ($PROJECT_NAME): solo procesos registrados y archivos temporales."
    else
      echo "Limpieza incompleta: hay procesos propios que no se pudieron detener." >&2
    fi
    exit "$rc"
    ;;

  *)
    echo "Uso: $0 {setup|info|dev-frontend|dev-backend|test-backend|test-frontend|archive}" >&2
    exit 1
    ;;
esac
