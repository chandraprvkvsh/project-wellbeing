#!/usr/bin/env bash
# Project Wellbeing for Jarvis: install/start/stop the always-on, unencrypted background stack (compose.jarvis.yml).
#
#   scripts/jarvis-up.sh [up] [--host 127.0.0.1] [--build] [--llm-env FILE]   install if needed, start, wait healthy
#   scripts/jarvis-up.sh status                                                 containers + health (no secrets)
#   scripts/jarvis-up.sh down                                                   stop (data kept in named volumes)
#
# Files (outside git, 0700 folder, 0600 files, never printed):
#   ${JARVIS_WELLBEING_HOME:-${XDG_CONFIG_HOME:-$HOME/.config}/jarvis-wellbeing}/stack.env  DB password (generated once),
#       model id, search gateway address
#   .../model.env  REMOTE_BASE_URL and REMOTE_API_KEY, filled from LOCAL_LLM_BASE_URL and LOCAL_LLM_API_KEY in your model env
#       file (--llm-env, default $JARVIS_LLM_ENV or ~/.config/local-llm/local-llm.env); read by the model relay only.
# Ports: app 127.0.0.1:28310 (fixed). Never touches other compose projects, containers, volumes or ports.
set -euo pipefail
umask 077

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
PROJECT=jarvis-wellbeing
PORT=28310
HOME_DIR="${JARVIS_WELLBEING_HOME:-${XDG_CONFIG_HOME:-$HOME/.config}/jarvis-wellbeing}"
STACK_ENV="$HOME_DIR/stack.env"
MODEL_ENV="$HOME_DIR/model.env"
LLM_ENV="${JARVIS_LLM_ENV:-${XDG_CONFIG_HOME:-$HOME/.config}/local-llm/local-llm.env}"
CMD=up
BUILD=0

die() { echo "jarvis-up: $*" >&2; exit 1; }
say() { echo "jarvis-up: $*"; }

while [ $# -gt 0 ]; do
  case "$1" in
    up|status|down) CMD="$1" ;;
    --host) shift; [ "${1:-}" = "127.0.0.1" ] || die "only --host 127.0.0.1 is supported (the app is loopback only)" ;;
    --build) BUILD=1 ;;
    --llm-env) shift; LLM_ENV="${1:?--llm-env needs a file}" ;;
    -h|--help) sed -n '2,15p' "$0"; exit 0 ;;
    *) die "unknown argument: $1" ;;
  esac
  shift
done

command -v docker >/dev/null || die "docker is not installed"
compose() { docker compose -p "$PROJECT" -f "$ROOT/compose.jarvis.yml" --env-file "$STACK_ENV" "$@"; }

# KEY=value lines only; values are taken literally (no shell evaluation of your file).
read_key() {
  local key="$1" file="$2" line
  line="$(grep -E "^(export[[:space:]]+)?${key}=" "$file" | tail -n 1 || true)"
  line="${line#export }"; line="${line#"${key}="}"
  line="${line%\"}"; line="${line#\"}"; line="${line%\'}"; line="${line#\'}"
  printf '%s' "$line"
}

write_files() {
  mkdir -p "$HOME_DIR"; chmod 700 "$HOME_DIR"
  [ -f "$LLM_ENV" ] || die "model env file not found (set --llm-env or JARVIS_LLM_ENV)"
  local url key model pw gw
  url="$(read_key LOCAL_LLM_BASE_URL "$LLM_ENV")"; key="$(read_key LOCAL_LLM_API_KEY "$LLM_ENV")"
  model="$(read_key LOCAL_LLM_MODEL "$LLM_ENV")"
  [ -n "$url" ] && [ -n "$key" ] && [ -n "$model" ] || die "the model env file lacks LOCAL_LLM_BASE_URL, LOCAL_LLM_API_KEY or LOCAL_LLM_MODEL"
  case "$model" in *[!A-Za-z0-9._:/-]*) die "LOCAL_LLM_MODEL has unexpected characters" ;; esac
  pw=""
  [ -f "$STACK_ENV" ] && pw="$(read_key PW_DB_PASSWORD "$STACK_ENV")"
  [ -n "$pw" ] || pw="$(od -An -tx1 -N24 /dev/urandom | tr -d ' \n')"
  gw="$(docker network inspect bridge -f '{{(index .IPAM.Config 0).Gateway}}' 2>/dev/null || true)"
  case "$gw" in 172.*|10.*|192.168.*) ;; *) die "could not find the docker0 bridge address for the search gateway" ;; esac
  { printf 'PW_DB_PASSWORD=%s\nREMOTE_MODEL=%s\nSEARCH_GATEWAY_IP=%s\nJARVIS_MODEL_ENV=%s\nTZ=%s\n' \
      "$pw" "$model" "$gw" "$MODEL_ENV" "${TZ:-UTC}"; } > "$STACK_ENV.tmp"
  mv "$STACK_ENV.tmp" "$STACK_ENV"
  { printf 'REMOTE_BASE_URL=%s\nREMOTE_API_KEY=%s\n' "$url" "$key"; } > "$MODEL_ENV.tmp"
  mv "$MODEL_ENV.tmp" "$MODEL_ENV"
  chmod 600 "$STACK_ENV" "$MODEL_ENV"
}

port_owner_ok() {
  # free, or already ours
  if ! (exec 3<>"/dev/tcp/127.0.0.1/$PORT") 2>/dev/null; then return 0; fi
  docker ps --filter "label=com.docker.compose.project=$PROJECT" --format '{{.Ports}}' | grep -q "127.0.0.1:$PORT->"
}

wait_healthy() {
  local i body
  for i in $(seq 1 90); do
    body="$(curl -s --noproxy '*' --max-time 3 "http://127.0.0.1:$PORT/api/health" || true)"
    case "$body" in *'"status":"ok"'*) say "healthy on http://127.0.0.1:$PORT"; return 0 ;; esac
    sleep 2
  done
  die "not healthy after 180 s; see: docker compose -p $PROJECT logs app"
}

check_loopback() {
  local bad
  bad="$(docker ps --filter "label=com.docker.compose.project=$PROJECT" --format '{{.Ports}}' | tr ',' '\n' \
    | grep -E -- '->' | grep -v '127.0.0.1:' || true)"
  if [ -n "$bad" ]; then compose stop; die "a port was published beyond 127.0.0.1; stopped"; fi
}

case "$CMD" in
  up)
    write_files
    port_owner_ok || die "127.0.0.1:$PORT is used by something else; not starting"
    if [ "$BUILD" = 1 ] || ! docker image inspect jarvis-wellbeing-app:local >/dev/null 2>&1; then
      say "building the image (a few minutes, once)"
      compose build app >/dev/null
    fi
    compose up -d --no-build >/dev/null
    check_loopback
    wait_healthy
    ;;
  status)
    [ -f "$STACK_ENV" ] || die "not installed (run scripts/jarvis-up.sh)"
    compose ps --format 'table {{.Service}}\t{{.State}}\t{{.Ports}}'
    curl -s --noproxy '*' --max-time 3 "http://127.0.0.1:$PORT/api/health" | grep -o '"status":"[a-z]*"' || say "app not answering"
    ;;
  down)
    [ -f "$STACK_ENV" ] || die "not installed"
    compose stop
    say "stopped (data kept; volumes jarvis-wellbeing_database and jarvis-wellbeing_app_data)"
    ;;
esac
