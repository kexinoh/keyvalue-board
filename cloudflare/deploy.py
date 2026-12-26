#!/usr/bin/env python3
"""Zero-dependency one-click Cloudflare Workers + D1 deployer for keyvalue-board (OSS)."""

import json
import os
import pathlib
import secrets
import sys
import urllib.error
import urllib.request
import uuid

ROOT = pathlib.Path(__file__).resolve().parent.parent
CF_DIR = ROOT / "cloudflare"
CORE_DIR = ROOT / "core"

COMPAT_DATE = "2026-12-01"


def cf_req(token, method, path, body=None, content_type="application/json"):
    url = f"https://api.cloudflare.com/client/v4{path}"
    headers = {
        "Authorization": f"Bearer {token}",
        "User-Agent": "keyvalue-board-oss-deploy/1.0",
    }
    data = None
    if body is not None:
        data = bytes(body) if isinstance(body, (bytes, bytearray)) else json.dumps(body).encode("utf-8")
        headers["Content-Type"] = content_type

    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", errors="replace")
        try:
            return exc.code, json.loads(raw)
        except Exception:
            return exc.code, raw


def build_multipart(parts):
    boundary = f"----cfboundary{uuid.uuid4().hex}"
    chunks = []
    for name, filename, content_type, data in parts:
        chunks.append(f"--{boundary}\r\n".encode())
        disp = f'Content-Disposition: form-data; name="{name}"'
        if filename:
            disp += f'; filename="{filename}"'
        chunks.append(f"{disp}\r\n".encode())
        chunks.append(f"Content-Type: {content_type}\r\n\r\n".encode())
        chunks.append(data if isinstance(data, bytes) else data.encode("utf-8"))
        chunks.append(b"\r\n")
    chunks.append(f"--{boundary}--\r\n".encode())
    return b"".join(chunks), f"multipart/form-data; boundary={boundary}"


def resolve_account_id(token):
    account_id = os.environ.get("CF_ACCOUNT_ID", "").strip()
    if account_id:
        return account_id
    st, res = cf_req(token, "GET", "/accounts")
    if st != 200 or not isinstance(res, dict) or not res.get("result"):
        sys.exit(f"ERROR: Could not auto-detect CF_ACCOUNT_ID (HTTP {st}). Please set CF_ACCOUNT_ID.")
    return res["result"][0]["id"]


def ensure_d1_database(token, account_id, db_name):
    explicit_id = os.environ.get("CF_D1_DATABASE_ID", "").strip()
    if explicit_id:
        return explicit_id

    st, res = cf_req(token, "GET", f"/accounts/{account_id}/d1/database")
    if st == 200 and isinstance(res, dict):
        for db in res.get("result", []):
            if db.get("name") == db_name:
                return db["uuid"]

    st, res = cf_req(token, "POST", f"/accounts/{account_id}/d1/database", {"name": db_name})
    if st not in (200, 201) or not isinstance(res, dict) or not res.get("success"):
        sys.exit(f"ERROR: Failed to create D1 database '{db_name}' (HTTP {st}): {res}")
    return res["result"]["uuid"]


def main():
    token = os.environ.get("CF_API_TOKEN", "").strip()
    if not token:
        sys.exit("ERROR: CF_API_TOKEN environment variable is required.")

    worker_name = os.environ.get("CF_WORKER_NAME", "keyvalue-board").strip()
    db_name = os.environ.get("CF_D1_DATABASE_NAME", "keyvalue-board-db").strip()
    custom_domain = os.environ.get("CF_CUSTOM_DOMAIN", "").strip()
    zone_id = os.environ.get("CF_ZONE_ID", "").strip()
    site_name = os.environ.get("SITE_NAME", "").strip()
    auth_token = os.environ.get("AUTH_TOKEN", "").strip()
    generated_token = False

    account_id = resolve_account_id(token)
    print(f"[1/5] Account ID: {account_id}")

    db_id = ensure_d1_database(token, account_id, db_name)
    print(f"[2/5] D1 Database '{db_name}': {db_id}")

    # Apply schema
    schema_sql = (CORE_DIR / "schema.sql").read_text(encoding="utf-8")
    statements = [s.strip() for s in schema_sql.split(";") if s.strip()]
    for stmt in statements:
        st, res = cf_req(token, "POST", f"/accounts/{account_id}/d1/database/{db_id}/query", {"sql": stmt})
        if st != 200 or not isinstance(res, dict) or not res.get("success"):
            sys.exit(f"ERROR: Schema apply failed (HTTP {st}): {res}")
    print(f"[3/5] Schema applied ({len(statements)} statements)")

    # Check if Worker already exists; if new and AUTH_TOKEN not set, auto-generate one
    st_exist, _ = cf_req(token, "GET", f"/accounts/{account_id}/workers/scripts/{worker_name}")
    if st_exist != 200 and not auth_token:
        auth_token = "kv_" + secrets.token_urlsafe(32)
        generated_token = True

    # Rewrite relative import from ../core/app.js -> ./core/app.js for flat module bundle
    worker_js = (CF_DIR / "worker.js").read_text(encoding="utf-8").replace("../core/app.js", "./core/app.js")
    app_js = (CORE_DIR / "app.js").read_text(encoding="utf-8")
    board_js = (CORE_DIR / "board.js").read_text(encoding="utf-8")
    docs_js = (CORE_DIR / "docs.js").read_text(encoding="utf-8")
    home_js = (CORE_DIR / "home.js").read_text(encoding="utf-8")

    bindings = [{"type": "d1", "name": "DB", "id": db_id}]
    if auth_token:
        bindings.append({"type": "secret_text", "name": "AUTH_TOKEN", "text": auth_token})
    if site_name:
        bindings.append({"type": "plain_text", "name": "SITE_NAME", "text": site_name})

    metadata = {
        "main_module": "worker.js",
        "compatibility_date": COMPAT_DATE,
        "bindings": bindings,
        "keep_bindings": ["secret_text", "plain_text"],
    }

    body, content_type = build_multipart(
        [
            ("metadata", None, "application/json", json.dumps(metadata)),
            ("worker.js", "worker.js", "application/javascript+module", worker_js),
            ("core/app.js", "core/app.js", "application/javascript+module", app_js),
            ("core/board.js", "core/board.js", "application/javascript+module", board_js),
            ("core/docs.js", "core/docs.js", "application/javascript+module", docs_js),
            ("core/home.js", "core/home.js", "application/javascript+module", home_js),
        ]
    )

    st, res = cf_req(
        token,
        "PUT",
        f"/accounts/{account_id}/workers/scripts/{worker_name}",
        body=body,
        content_type=content_type,
    )
    if st != 200 or not isinstance(res, dict) or not res.get("success"):
        sys.exit(f"ERROR: Worker deploy failed (HTTP {st}): {res}")
    print(f"[4/5] Worker '{worker_name}' deployed (etag={res['result'].get('etag', '')[:12]})")

    # Bind custom domain or enable workers.dev subdomain
    live_url = ""
    if custom_domain:
        if not zone_id:
            parts = custom_domain.split(".")
            root_zone = ".".join(parts[-2:]) if len(parts) >= 2 else custom_domain
            st_z, res_z = cf_req(token, "GET", f"/zones?name={root_zone}")
            if st_z == 200 and isinstance(res_z, dict) and res_z.get("result"):
                zone_id = res_z["result"][0]["id"]
        if not zone_id:
            sys.exit(f"ERROR: Could not resolve CF_ZONE_ID for '{custom_domain}'. Please set CF_ZONE_ID.")
        st_d, res_d = cf_req(
            token,
            "PUT",
            f"/accounts/{account_id}/workers/domains",
            {
                "zone_id": zone_id,
                "hostname": custom_domain,
                "service": worker_name,
                "environment": "production",
            },
        )
        if st_d not in (200, 201) or not isinstance(res_d, dict) or not res_d.get("success"):
            sys.exit(f"ERROR: Custom domain bind failed (HTTP {st_d}): {res_d}")
        live_url = f"https://{custom_domain}"
    else:
        cf_req(token, "POST", f"/accounts/{account_id}/workers/scripts/{worker_name}/subdomain", {"enabled": True})
        st_s, res_s = cf_req(token, "GET", f"/accounts/{account_id}/workers/subdomain")
        sub = res_s.get("result", {}).get("subdomain", "") if isinstance(res_s, dict) else ""
        live_url = f"https://{worker_name}.{sub}.workers.dev" if sub else f"Worker '{worker_name}'"

    print(f"[5/5] Deployed successfully!")
    print(f"\n  Live URL  : {live_url}")
    print(f"  Dashboard : {live_url}/board")
    print(f"  API Docs  : {live_url}/docs  (Markdown: {live_url}/docs.md)")
    if generated_token:
        print(f"\n  Generated Master AUTH_TOKEN (save this now!):\n  {auth_token}\n")


if __name__ == "__main__":
    main()
