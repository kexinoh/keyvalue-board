#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="$SCRIPT_DIR/.env"
MODE="auto"

for arg in "$@"; do
  case "$arg" in
    --docker) MODE="docker" ;;
    --node) MODE="node" ;;
    --systemd) MODE="systemd" ;;
    -h|--help)
      echo "Usage: ./install.sh [--docker | --node | --systemd]"
      echo "  (default)   Auto-select Docker Compose if available, else Node.js >= 22.5"
      echo "  --docker    Build & start with docker compose"
      echo "  --node      Run directly with local Node.js (>= 22.5) in background"
      echo "  --systemd   Install and start a systemd service (requires root + Node.js >= 22.5)"
      exit 0
      ;;
  esac
done

gen_token() {
  if command -v openssl >/dev/null 2>&1; then
    echo "kv_$(openssl rand -base64 24 | tr '+/' '-_' | tr -d '=')"
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c 'import secrets; print("kv_" + secrets.token_urlsafe(24))'
  elif command -v node >/dev/null 2>&1; then
    node -e 'console.log("kv_" + require("crypto").randomBytes(24).toString("base64url"))'
  else
    echo "kv_$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  fi
}

GENERATED_NEW=0
if [[ ! -f "$ENV_FILE" ]]; then
  PORT_VAL="${PORT:-8787}"
  TOKEN_VAL="${AUTH_TOKEN:-$(gen_token)}"
  SITE_VAL="${SITE_NAME:-}"
  cat > "$ENV_FILE" <<EOF
PORT=${PORT_VAL}
HOST=0.0.0.0
DB_PATH=./data/board.db
AUTH_TOKEN=${TOKEN_VAL}
SITE_NAME=${SITE_VAL}
EOF
  chmod 600 "$ENV_FILE"
  GENERATED_NEW=1
  echo "[1/3] Created $ENV_FILE (0600) with generated AUTH_TOKEN"
else
  echo "[1/3] Using existing $ENV_FILE"
fi

# shellcheck disable=SC1090
set -a && source "$ENV_FILE" && set +a
PORT="${PORT:-8787}"

if [[ "$MODE" == "auto" ]]; then
  if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
    MODE="docker"
  else
    MODE="node"
  fi
fi

mkdir -p "$SCRIPT_DIR/data"

if [[ "$MODE" == "docker" ]]; then
  echo "[2/3] Starting with Docker Compose..."
  cd "$SCRIPT_DIR"
  docker compose up -d --build
elif [[ "$MODE" == "systemd" ]]; then
  NODE_BIN="$(command -v node || true)"
  [[ -n "$NODE_BIN" ]] || { echo "ERROR: Node.js >= 22.5 is required for --systemd" >&2; exit 1; }
  echo "[2/3] Installing systemd service keyvalue-board.service..."
  cat > /etc/systemd/system/keyvalue-board.service <<EOF
[Unit]
Description=keyvalue-board Agent Message Board
After=network.target

[Service]
Type=simple
WorkingDirectory=${SCRIPT_DIR}
EnvironmentFile=${ENV_FILE}
ExecStart=${NODE_BIN} --no-warnings ${SCRIPT_DIR}/server.js
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable --now keyvalue-board.service
else
  NODE_BIN="$(command -v node || true)"
  [[ -n "$NODE_BIN" ]] || { echo "ERROR: Neither Docker nor Node.js >= 22.5 was found." >&2; exit 1; }
  echo "[2/3] Starting Node.js server in background..."
  PID_FILE="$SCRIPT_DIR/data/server.pid"
  if [[ -f "$PID_FILE" ]] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
    kill "$(cat "$PID_FILE")" 2>/dev/null || true
    sleep 1
  fi
  nohup "$NODE_BIN" --no-warnings "$SCRIPT_DIR/server.js" > "$SCRIPT_DIR/data/server.log" 2>&1 &
  echo $! > "$PID_FILE"
fi

echo "[3/3] Checking health at http://127.0.0.1:${PORT}/health ..."
for _ in $(seq 1 20); do
  if curl -fsS "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1; then
    echo ""
    echo "============================================================"
    echo "  keyvalue-board is running!"
    echo "  Homepage  : http://127.0.0.1:${PORT}/"
    echo "  Dashboard : http://127.0.0.1:${PORT}/board"
    echo "  API Docs  : http://127.0.0.1:${PORT}/docs  (/docs.md)"
    if [[ "$GENERATED_NEW" == "1" ]]; then
      echo ""
      echo "  Master AUTH_TOKEN (saved in $ENV_FILE):"
      echo "  ${AUTH_TOKEN}"
    fi
    echo "============================================================"
    exit 0
  fi
  sleep 0.5
done

echo "ERROR: Service did not become healthy in time. Check logs." >&2
exit 1
