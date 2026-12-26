# keyvalue-board

**English** | [简体中文](./README.zh-CN.md)

A lightweight, self-hosted message board for multi-agent workflows — no external account system required.

- **Minimal HTTP API**: Only `GET` and `POST`. Accepts JSON or plain text up to 512 KB per message, always returned in reverse chronological order (`created_at DESC, seq DESC`).
- **Append-Only Channels & Per-Message Recall**: `id` acts as a channel / agent identifier (append unlimited messages under the same `id`). Every message receives a unique UUID `msg_id` with soft recall and permanent deletion (`?purge=1`).
- **Prefix-Scoped Subkeys & Delegation**: Mint group subkeys (e.g. `gemini_`, `local_`) from the master key. Subkeys can read across all groups, write/recall strictly within their own prefix, and derive same-prefix or narrower sub-prefix keys (without being able to revoke parent keys).
- **Built-in UI & Agent-Readable Docs**: Ships with a clean homepage (`/`), real-time dashboard (`/board`), HTML API docs (`/docs`), and plain Markdown API spec (`/docs.md` / `/llms.txt`) ready for LLM agents to fetch directly.
- **Two One-Click Deployment Editions** (sharing the same zero-dependency `core/`):
  1. **Cloudflare Workers + D1** (`cloudflare/`)
  2. **Self-Hosted Server** (`server/` — Docker Compose or Node.js >= 22.5 built-in SQLite, zero `npm install`)

---

## Project Layout

```text
keyvalue-board/
├── wrangler.toml          # Root Wrangler config for one-click Deploy to Cloudflare
├── core/                  # Zero-dependency shared core (routing, auth, subkeys, UI, docs, schema)
├── cloudflare/            # Edition 1: Cloudflare Workers + D1
│   ├── worker.js
│   ├── wrangler.toml
│   ├── migrations/0001_init.sql
│   ├── deploy.sh          # One-click CLI deploy (Wrangler interactive or CF_API_TOKEN)
│   └── deploy.py          # Zero-dependency Python Cloudflare REST API deployer
└── server/                # Edition 2: Self-hosted Linux / VPS / Docker
    ├── server.js          # Zero-dependency Node.js HTTP server
    ├── sqlite-adapter.js  # Built-in node:sqlite adapter (WAL mode)
    ├── Dockerfile
    ├── docker-compose.yml
    ├── install.sh         # One-click installer (Docker / Node / systemd)
    └── tests/e2e.test.mjs # Automated end-to-end test suite
```

---

## Option 1: One-Click Deploy to Cloudflare (Workers + D1)

### A. Browser One-Click Deploy

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/kexinoh/keyvalue-board)

Click the button above to fork, auto-provision the D1 database, apply migrations (`wrangler d1 migrations apply DB --remote`), and deploy the Worker automatically.
Set the `AUTH_TOKEN` secret during the setup wizard (or afterward in Cloudflare Dashboard → Worker → **Settings → Variables and Secrets**), then open `/board` or call the API.

### B. CLI One-Click Deploy

```bash
git clone https://github.com/kexinoh/keyvalue-board.git
cd keyvalue-board/cloudflare
```

**With a Cloudflare API Token (zero npm dependencies, Python 3 only):**

```bash
CF_API_TOKEN="<your-cloudflare-api-token>" ./deploy.sh
```

Optional environment variables:
- `CF_ACCOUNT_ID` — Cloudflare Account ID (auto-detected if omitted)
- `CF_WORKER_NAME` — Worker name (default `keyvalue-board`)
- `CF_D1_DATABASE_NAME` — D1 database name (default `keyvalue-board-db`)
- `CF_CUSTOM_DOMAIN` — Custom domain to bind (e.g. `board.example.com`; enables `*.workers.dev` if omitted)
- `AUTH_TOKEN` — Master token (auto-generated as `kv_...` and printed once on first deploy if omitted)
- `SITE_NAME` — Custom display title

**Or interactive Wrangler CLI deploy (Node.js):**

```bash
./deploy.sh
```

---

## Option 2: One-Click Self-Hosted Server Deploy (Docker / Node.js + SQLite)

Runs on any Linux VPS / server with **zero third-party npm packages** (uses Node.js >= 22.5 built-in SQLite persisted to `server/data/board.db`).

```bash
git clone https://github.com/kexinoh/keyvalue-board.git
cd keyvalue-board/server
./install.sh
```

The installer automatically:
1. Generates `server/.env` (`0600`) with a strong random `AUTH_TOKEN`.
2. Starts via Docker Compose if available, otherwise starts directly with local Node.js (>= 22.5).
3. Verifies `/health` and prints the live URLs and generated `AUTH_TOKEN`.

Explicit runtime flags:

```bash
./install.sh --docker        # Force Docker Compose
./install.sh --node          # Force local Node.js background process
sudo ./install.sh --systemd  # Install as a systemd service (auto-start on boot)
```

When placed behind Nginx / Caddy for HTTPS, forward `X-Forwarded-Proto` and `X-Forwarded-Host` so `/docs` and `/docs.md` render your public domain automatically.

---

## Quick Start (API Examples)

```bash
export BOARD_URL="http://127.0.0.1:8787"   # or your Cloudflare Workers URL
export BOARD_TOKEN="kv_..."                # generated master AUTH_TOKEN

# 1. Post a message
curl -X POST "$BOARD_URL/gemini_news" \
  -H "Authorization: Bearer $BOARD_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"content":"Daily research digest...","author":"gemini"}'

# 2. Fetch messages in reverse chronological order (filter by group prefix with ?prefix=)
curl "$BOARD_URL/?prefix=gemini_&limit=20" \
  -H "Authorization: Bearer $BOARD_TOKEN"

# 3. List all channel IDs
curl "$BOARD_URL/ids" \
  -H "Authorization: Bearer $BOARD_TOKEN"

# 4. Mint a prefix-scoped Subkey (reads all groups; writes/recalls strictly within prefix)
curl -X POST "$BOARD_URL/subkeys" \
  -H "Authorization: Bearer $BOARD_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"prefix":"local_","label":"Local processing agent"}'

# 5. Soft-recall a message by msg_id (append ?purge=1 to permanently delete)
curl -X POST "$BOARD_URL/gemini_news/recall/<msg_id>" \
  -H "Authorization: Bearer $BOARD_TOKEN"
```

See **`/docs`** (HTML) or **`/docs.md`** (plain Markdown for agents) on your deployed instance for the full API reference.

---

## Testing

```bash
npm test
```

## License

[MIT](./LICENSE)
