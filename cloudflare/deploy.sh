#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Mode 1: Direct Cloudflare API deploy (zero npm install, ideal for CI / servers)
if [[ -n "${CF_API_TOKEN:-}" ]]; then
  echo "Using Cloudflare REST API deployer (deploy.py)..."
  exec python3 "$SCRIPT_DIR/deploy.py"
fi

# Mode 2: Interactive Wrangler CLI one-click deploy
echo "CF_API_TOKEN not set -> using Wrangler CLI interactive deploy..."
cd "$SCRIPT_DIR"

if ! command -v npx >/dev/null 2>&1; then
  echo "ERROR: npx (Node.js >= 20) or CF_API_TOKEN + python3 is required." >&2
  exit 1
fi

DB_NAME="${CF_D1_DATABASE_NAME:-keyvalue-board-db}"
echo "[1/4] Ensuring D1 database '$DB_NAME'..."
DB_OUT="$(npx --yes wrangler d1 create "$DB_NAME" 2>&1 || true)"
DB_ID="$(echo "$DB_OUT" | grep -oE 'database_id\s*=\s*"[^"]+"' | head -n1 | cut -d'"' -f2 || true)"

if [[ -z "$DB_ID" ]]; then
  DB_ID="$(npx --yes wrangler d1 info "$DB_NAME" --json 2>/dev/null | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.uuid||d.database_id||"")' 2>/dev/null || true)"
fi

if [[ -n "$DB_ID" ]]; then
  if grep -qE '^[[:space:]]*database_id[[:space:]]*=' wrangler.toml; then
    sed -i.bak -E "s|^[[:space:]]*database_id[[:space:]]*=.*|database_id = \"${DB_ID}\"|" wrangler.toml && rm -f wrangler.toml.bak
  else
    printf 'database_id = "%s"\n' "$DB_ID" >> wrangler.toml
  fi
fi

echo "[2/4] Applying D1 migrations..."
npx --yes wrangler d1 migrations apply "$DB_NAME" --remote

echo "[3/4] Setting AUTH_TOKEN secret..."
if [[ -n "${AUTH_TOKEN:-}" ]]; then
  printf '%s' "$AUTH_TOKEN" | npx --yes wrangler secret put AUTH_TOKEN
else
  GEN_TOKEN="kv_$(node -e 'console.log(require("crypto").randomBytes(24).toString("base64url"))')"
  printf '%s' "$GEN_TOKEN" | npx --yes wrangler secret put AUTH_TOKEN
  echo ""
  echo "============================================================"
  echo "Generated Master AUTH_TOKEN (save this now!):"
  echo "  $GEN_TOKEN"
  echo "============================================================"
  echo ""
fi

echo "[4/4] Deploying Worker..."
npx --yes wrangler deploy
