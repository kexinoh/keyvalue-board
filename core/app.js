import { BOARD_HTML } from "./board.js";
import { DOCS_HTML, DOCS_MD } from "./docs.js";
import { HOME_HTML } from "./home.js";

const MAX_BODY_BYTES = 512 * 1024;
const MAX_CONTENT_CHARS = 512 * 1024;
const MAX_AUTHOR_CHARS = 128;
const MAX_META_CHARS = 65536;
const MAX_ID_CHARS = 128;
const MAX_LABEL_CHARS = 128;
const MAX_PREFIX_CHARS = 64;
const SUBKEY_RAND_LEN = 24;
const DEFAULT_ID = "default";
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;

const ID_PATTERN = /^[A-Za-z0-9._:@-]+$/;
const PREFIX_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}_$/;
const RESERVED_IDS = new Set([
  "health",
  "messages",
  "recall",
  "ids",
  "board",
  "ui",
  "subkeys",
  "docs",
  "docs.md",
  "llms.txt",
]);
const BASE62 = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, X-API-Key, Content-Type",
};

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

function htmlResponse(html, status = 200) {
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    },
  });
}

function markdownResponse(md, status = 200) {
  return new Response(md, {
    status,
    headers: {
      "Content-Type": "text/markdown; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...CORS_HEADERS,
    },
  });
}

function errorResponse(status, error, detail, extraHeaders = {}) {
  const payload = { ok: false, error };
  if (detail !== undefined) payload.detail = detail;
  return jsonResponse(payload, status, extraHeaders);
}

async function sha256Bytes(str) {
  const data = new TextEncoder().encode(str);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return new Uint8Array(digest);
}

async function sha256Hex(str) {
  const bytes = await sha256Bytes(str);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

function constantTimeBytesEqual(a, b) {
  if (a.length !== b.length) return false;
  if (typeof crypto?.subtle?.timingSafeEqual === "function") {
    return crypto.subtle.timingSafeEqual(a, b);
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

async function constantTimeEqual(a, b) {
  const [ha, hb] = await Promise.all([sha256Bytes(a), sha256Bytes(b)]);
  return constantTimeBytesEqual(ha, hb);
}

function randomBase62(length) {
  const out = [];
  const limit = Math.floor(256 / BASE62.length) * BASE62.length;
  while (out.length < length) {
    const buf = new Uint8Array(length * 2);
    crypto.getRandomValues(buf);
    for (let i = 0; i < buf.length && out.length < length; i++) {
      if (buf[i] < limit) {
        out.push(BASE62[buf[i] % BASE62.length]);
      }
    }
  }
  return out.join("");
}

function prefixUpperBound(prefix) {
  const lastCode = prefix.charCodeAt(prefix.length - 1);
  return prefix.slice(0, -1) + String.fromCharCode(lastCode + 1);
}

function normalizePrefix(raw) {
  if (typeof raw !== "string") return { ok: false, detail: "prefix/group must be a string" };
  let val = raw.trim();
  if (!val) return { ok: false, detail: "prefix/group is required" };
  if (!val.endsWith("_")) {
    val += "_";
  }
  if (val.length > MAX_PREFIX_CHARS) {
    return { ok: false, detail: `prefix exceeds ${MAX_PREFIX_CHARS} chars` };
  }
  if (!PREFIX_PATTERN.test(val)) {
    return {
      ok: false,
      detail: "prefix must start with [A-Za-z0-9] and contain only [A-Za-z0-9._-] ending with '_'",
    };
  }
  const stem = val.slice(0, -1).toLowerCase();
  if (RESERVED_IDS.has(stem)) {
    return { ok: false, detail: `prefix '${val}' uses a reserved name` };
  }
  return { ok: true, value: val };
}

function extractToken(request) {
  const auth = request.headers.get("Authorization");
  if (auth) {
    const match = auth.match(/^Bearer\s+(.+)$/i);
    if (match) return match[1].trim();
  }
  const apiKey = request.headers.get("X-API-Key");
  if (apiKey) return apiKey.trim();
  return null;
}

async function authenticate(request, env, db) {
  const rawTokens = typeof env.AUTH_TOKEN === "string" ? env.AUTH_TOKEN : "";
  const validMasterTokens = rawTokens
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);

  if (validMasterTokens.length === 0) {
    return { ok: false, status: 503, error: "server_auth_not_configured" };
  }

  const provided = extractToken(request);
  if (!provided) {
    return { ok: false, status: 401, error: "unauthorized" };
  }

  let matchedMaster = false;
  for (const token of validMasterTokens) {
    if (await constantTimeEqual(provided, token)) {
      matchedMaster = true;
    }
  }
  if (matchedMaster) {
    return { ok: true, role: "master", prefix: null, keyId: null };
  }

  const keyHash = await sha256Hex(provided);
  const sub = await db.first(
    "SELECT key_id, prefix, label, revoked_at FROM subkeys WHERE key_hash = ?",
    [keyHash]
  );

  if (sub && (sub.revoked_at === null || sub.revoked_at === undefined)) {
    return {
      ok: true,
      role: "subkey",
      prefix: sub.prefix,
      keyId: sub.key_id,
      label: sub.label ?? null,
    };
  }

  return { ok: false, status: 401, error: "unauthorized" };
}

function decodeSegment(seg) {
  try {
    return { ok: true, value: decodeURIComponent(seg) };
  } catch {
    return { ok: false };
  }
}

function parseRoute(pathname) {
  const trimmed = pathname.replace(/\/+$/, "") || "/";
  if (trimmed === "/health") return { type: "health" };
  if (trimmed === "/board" || trimmed === "/ui") return { type: "board" };
  if (trimmed === "/docs") return { type: "docs_html" };
  if (trimmed === "/docs.md" || trimmed === "/llms.txt") return { type: "docs_md" };
  if (trimmed === "/" || trimmed === "/messages") return { type: "all" };
  if (trimmed === "/ids" || trimmed === "/messages/ids") return { type: "ids" };

  let segments = trimmed.slice(1).split("/");

  if (segments[0] === "subkeys") {
    if (segments.length === 1) return { type: "subkeys" };
    if (segments[1] === "revoke" && (segments.length === 2 || segments.length === 3)) {
      if (segments.length === 2) return { type: "subkeys_revoke", keyId: null };
      const k = decodeSegment(segments[2]);
      if (!k.ok) return { type: "bad_encoding" };
      return { type: "subkeys_revoke", keyId: k.value };
    }
    return { type: "not_found" };
  }

  if (segments[0] === "messages") {
    segments = segments.slice(1);
  }

  if (segments[0] === "recall") {
    if (segments.length === 1) return { type: "recall", id: null, msgId: null };
    if (segments.length === 2) {
      const m = decodeSegment(segments[1]);
      if (!m.ok) return { type: "bad_encoding" };
      return { type: "recall", id: null, msgId: m.value };
    }
    return { type: "not_found" };
  }

  if (segments.length === 1) {
    const c = decodeSegment(segments[0]);
    if (!c.ok) return { type: "bad_encoding" };
    return { type: "channel", id: c.value };
  }

  if ((segments.length === 2 || segments.length === 3) && segments[1] === "recall") {
    const c = decodeSegment(segments[0]);
    if (!c.ok) return { type: "bad_encoding" };
    if (segments.length === 2) return { type: "recall", id: c.value, msgId: null };
    const m = decodeSegment(segments[2]);
    if (!m.ok) return { type: "bad_encoding" };
    return { type: "recall", id: c.value, msgId: m.value };
  }

  return { type: "not_found" };
}

function validateId(id) {
  if (typeof id !== "string") return "id must be a string";
  const value = id.trim();
  if (value.length === 0 || value.length > MAX_ID_CHARS) {
    return `id length must be 1..${MAX_ID_CHARS}`;
  }
  if (!ID_PATTERN.test(value)) {
    return "id may only contain [A-Za-z0-9._:@-]";
  }
  if (RESERVED_IDS.has(value.toLowerCase())) {
    return `id '${value}' is reserved`;
  }
  return null;
}

function parseTimestampParam(raw, name) {
  if (raw === null || raw === "") return { ok: true, value: null };
  if (/^\d+$/.test(raw)) {
    const num = Number(raw);
    if (!Number.isSafeInteger(num) || num < 0) {
      return { ok: false, detail: `invalid ${name} timestamp` };
    }
    return { ok: true, value: num };
  }
  const parsed = Date.parse(raw);
  if (Number.isNaN(parsed)) {
    return { ok: false, detail: `invalid ${name} timestamp (use epoch ms or ISO-8601)` };
  }
  return { ok: true, value: parsed };
}

function parseBoolParam(raw) {
  if (typeof raw === "boolean") return raw;
  if (typeof raw !== "string") return false;
  return raw === "1" || raw.toLowerCase() === "true";
}

function formatRow(row) {
  let meta = null;
  if (row.meta !== null && row.meta !== undefined) {
    try {
      meta = JSON.parse(row.meta);
    } catch {
      meta = row.meta;
    }
  }
  const out = {
    msg_id: row.msg_id,
    id: row.id,
    content: row.content,
    author: row.author ?? null,
    meta,
    created_at: row.created_at,
    created_at_iso: new Date(row.created_at).toISOString(),
  };
  if (row.recalled_at !== null && row.recalled_at !== undefined) {
    out.recalled = true;
    out.recalled_at = row.recalled_at;
    out.recalled_at_iso = new Date(row.recalled_at).toISOString();
  }
  return out;
}

function formatSubkeyRow(row) {
  const out = {
    key_id: row.key_id,
    prefix: row.prefix,
    key_preview: row.key_preview,
    label: row.label ?? null,
    parent_key_id: row.parent_key_id ?? null,
    created_at: row.created_at,
    created_at_iso: new Date(row.created_at).toISOString(),
    active: row.revoked_at === null || row.revoked_at === undefined,
  };
  if (row.revoked_at !== null && row.revoked_at !== undefined) {
    out.revoked_at = row.revoked_at;
    out.revoked_at_iso = new Date(row.revoked_at).toISOString();
  }
  return out;
}

function canRevokeSubkey(auth, row) {
  if (auth.role === "master") return true;
  if (!row.prefix.startsWith(auth.prefix)) return false;
  return (
    row.parent_key_id === auth.keyId ||
    row.key_id === auth.keyId ||
    row.prefix.length > auth.prefix.length
  );
}

async function readBodyText(request) {
  const contentLength = request.headers.get("Content-Length");
  if (contentLength !== null && Number(contentLength) > MAX_BODY_BYTES) {
    return { ok: false, status: 413, error: "payload_too_large" };
  }
  const buf = await request.arrayBuffer();
  if (buf.byteLength > MAX_BODY_BYTES) {
    return { ok: false, status: 413, error: "payload_too_large" };
  }
  return { ok: true, text: new TextDecoder("utf-8").decode(buf) };
}

function escapeHtmlAttr(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderTemplate(template, url, env, isHtml = true) {
  const rawName = (typeof env.SITE_NAME === "string" && env.SITE_NAME.trim()) || url.host || "keyvalue-board";
  const rawBase = url.origin;
  const siteName = isHtml ? escapeHtmlAttr(rawName) : rawName;
  const baseUrl = isHtml ? escapeHtmlAttr(rawBase) : rawBase;
  return template.replaceAll("{{SITE_NAME}}", siteName).replaceAll("{{BASE_URL}}", baseUrl);
}

async function handleGetSubkeys(url, auth, db) {
  const sp = url.searchParams;
  const includeRevoked = parseBoolParam(sp.get("include_revoked"));
  const prefixParam = sp.get("prefix") ?? sp.get("group");

  const conditions = [];
  const binds = [];

  if (!includeRevoked) {
    conditions.push("revoked_at IS NULL");
  }
  if (prefixParam !== null && prefixParam !== "") {
    const norm = normalizePrefix(prefixParam);
    if (!norm.ok) return errorResponse(400, "invalid_prefix", norm.detail);
    if (auth.prefix !== null && !norm.value.startsWith(auth.prefix)) {
      return errorResponse(
        403,
        "forbidden",
        `subkey is scoped to prefix '${auth.prefix}' and cannot list '${norm.value}'`
      );
    }
    conditions.push("prefix = ?");
    binds.push(norm.value);
  } else if (auth.prefix !== null) {
    conditions.push("prefix >= ? AND prefix < ?");
    binds.push(auth.prefix, prefixUpperBound(auth.prefix));
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const results = await db.all(
    `SELECT key_id, prefix, key_preview, label, parent_key_id, created_at, revoked_at
     FROM subkeys
     ${whereClause}
     ORDER BY created_at DESC`,
    binds
  );

  const rows = results.map((row) => ({
    ...formatSubkeyRow(row),
    can_revoke: canRevokeSubkey(auth, row),
  }));
  const resp = { ok: true, role: auth.role, count: rows.length, data: rows };
  if (auth.prefix !== null) {
    resp.write_scope = auth.prefix;
  }
  return jsonResponse(resp);
}

async function handleCreateSubkey(request, url, auth, db) {
  const bodyRead = await readBodyText(request);
  if (!bodyRead.ok) return errorResponse(bodyRead.status, bodyRead.error);

  const sp = url.searchParams;
  let payload = {};
  const rawText = bodyRead.text.trim();
  if (rawText.length > 0) {
    try {
      const parsed = JSON.parse(rawText);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return errorResponse(400, "invalid_json", "JSON body must be an object");
      }
      payload = parsed;
    } catch {
      return errorResponse(400, "invalid_json", "failed to parse JSON body");
    }
  }

  let rawPrefix = payload.prefix ?? payload.group ?? sp.get("prefix") ?? sp.get("group");
  if ((rawPrefix === undefined || rawPrefix === null || rawPrefix === "") && auth.prefix !== null) {
    rawPrefix = auth.prefix;
  }
  const norm = normalizePrefix(rawPrefix);
  if (!norm.ok) return errorResponse(400, "invalid_prefix", norm.detail);
  const prefix = norm.value;

  if (auth.prefix !== null && !prefix.startsWith(auth.prefix)) {
    return errorResponse(
      403,
      "forbidden",
      `subkey with prefix '${auth.prefix}' can only derive subkeys starting with '${auth.prefix}'`
    );
  }

  let label = payload.label ?? sp.get("label");
  if (label !== undefined && label !== null) {
    if (typeof label !== "string") {
      return errorResponse(400, "invalid_label", "label must be a string");
    }
    label = label.trim();
    if (label.length === 0) label = null;
    else if (label.length > MAX_LABEL_CHARS) {
      return errorResponse(400, "invalid_label", `label exceeds ${MAX_LABEL_CHARS} chars`);
    }
  } else {
    label = null;
  }

  const keyId = crypto.randomUUID();
  const rand = randomBase62(SUBKEY_RAND_LEN);
  const fullKey = prefix + rand;
  const keyHash = await sha256Hex(fullKey);
  const keyPreview = `${prefix}${rand.slice(0, 4)}...${rand.slice(-4)}`;
  const parentKeyId = auth.role === "subkey" ? auth.keyId : null;
  const now = Date.now();

  await db.run(
    `INSERT INTO subkeys (key_id, prefix, key_hash, key_preview, label, parent_key_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [keyId, prefix, keyHash, keyPreview, label, parentKeyId, now]
  );

  return jsonResponse(
    {
      ok: true,
      data: {
        key_id: keyId,
        prefix,
        key: fullKey,
        key_preview: keyPreview,
        label,
        parent_key_id: parentKeyId,
        created_at: now,
        created_at_iso: new Date(now).toISOString(),
        active: true,
      },
    },
    201
  );
}

async function handleRevokeSubkey(request, url, routeKeyId, auth, db) {
  const bodyRead = await readBodyText(request);
  if (!bodyRead.ok) return errorResponse(bodyRead.status, bodyRead.error);

  const sp = url.searchParams;
  let payload = {};
  const rawText = bodyRead.text.trim();
  if (rawText.length > 0) {
    try {
      const parsed = JSON.parse(rawText);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return errorResponse(400, "invalid_json", "JSON body must be an object");
      }
      payload = parsed;
    } catch {
      return errorResponse(400, "invalid_json", "failed to parse JSON body");
    }
  }

  let keyId = routeKeyId ?? payload.key_id ?? sp.get("key_id");
  const rawKey = payload.key;

  let existing = null;
  if (typeof keyId === "string" && keyId.trim()) {
    keyId = keyId.trim();
    existing = await db.first(
      "SELECT key_id, prefix, key_preview, label, parent_key_id, created_at, revoked_at FROM subkeys WHERE key_id = ?",
      [keyId]
    );
  } else if (typeof rawKey === "string" && rawKey.trim()) {
    const hash = await sha256Hex(rawKey.trim());
    existing = await db.first(
      "SELECT key_id, prefix, key_preview, label, parent_key_id, created_at, revoked_at FROM subkeys WHERE key_hash = ?",
      [hash]
    );
  } else {
    return errorResponse(400, "missing_key_id", "key_id (or key) is required");
  }

  if (!existing) return errorResponse(404, "not_found", "subkey not found");

  if (!canRevokeSubkey(auth, existing)) {
    return errorResponse(
      403,
      "forbidden",
      "subkey can only revoke keys it derived, narrower sub-prefixes, or itself"
    );
  }

  if (existing.revoked_at !== null && existing.revoked_at !== undefined) {
    return jsonResponse({
      ok: true,
      revoked: true,
      already_revoked: true,
      data: formatSubkeyRow(existing),
    });
  }

  const now = Date.now();
  await db.run("UPDATE subkeys SET revoked_at = ? WHERE key_id = ?", [now, existing.key_id]);

  return jsonResponse({
    ok: true,
    revoked: true,
    already_revoked: false,
    data: formatSubkeyRow({ ...existing, revoked_at: now }),
  });
}

async function handleGetIds(url, auth, db) {
  const sp = url.searchParams;
  const includeRecalled = parseBoolParam(sp.get("include_recalled"));
  const prefixParam = sp.get("prefix") ?? sp.get("group");

  let filterPrefix = null;
  if (prefixParam !== null && prefixParam !== "") {
    const norm = normalizePrefix(prefixParam);
    if (!norm.ok) return errorResponse(400, "invalid_prefix", norm.detail);
    filterPrefix = norm.value;
  }

  let limit = MAX_LIMIT;
  if (sp.has("limit")) {
    const parsed = Number(sp.get("limit"));
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_LIMIT) {
      return errorResponse(400, "invalid_param", `limit must be an integer in 1..${MAX_LIMIT}`);
    }
    limit = parsed;
  }

  let offset = 0;
  if (sp.has("offset")) {
    const parsed = Number(sp.get("offset"));
    if (!Number.isInteger(parsed) || parsed < 0) {
      return errorResponse(400, "invalid_param", "offset must be a non-negative integer");
    }
    offset = parsed;
  }

  const conditions = [];
  const binds = [];

  if (!includeRecalled) {
    conditions.push("recalled_at IS NULL");
  }
  if (filterPrefix !== null) {
    conditions.push("id >= ? AND id < ?");
    binds.push(filterPrefix, prefixUpperBound(filterPrefix));
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

  const sql = includeRecalled
    ? `SELECT
         id,
         COUNT(*) AS total,
         SUM(CASE WHEN recalled_at IS NULL THEN 1 ELSE 0 END) AS count,
         MAX(created_at) AS latest_at,
         MIN(created_at) AS first_at
       FROM messages
       ${whereClause}
       GROUP BY id
       ORDER BY latest_at DESC, id ASC
       LIMIT ? OFFSET ?`
    : `SELECT
         id,
         COUNT(*) AS count,
         MAX(created_at) AS latest_at,
         MIN(created_at) AS first_at
       FROM messages
       ${whereClause}
       GROUP BY id
       ORDER BY latest_at DESC, id ASC
       LIMIT ? OFFSET ?`;

  const results = await db.all(sql, [...binds, limit, offset]);
  const rows = results.map((row) => {
    const item = {
      id: row.id,
      count: Number(row.count ?? 0),
      latest_at: row.latest_at,
      latest_at_iso: new Date(row.latest_at).toISOString(),
      first_at: row.first_at,
      first_at_iso: new Date(row.first_at).toISOString(),
    };
    if (includeRecalled) {
      item.total = Number(row.total ?? item.count);
    }
    return item;
  });

  const resp = {
    ok: true,
    role: auth.role,
    count: rows.length,
    limit,
    offset,
    data: rows,
  };
  if (auth.prefix !== null) resp.write_scope = auth.prefix;
  if (filterPrefix !== null) resp.prefix = filterPrefix;
  return jsonResponse(resp);
}

async function handleGet(url, pathId, auth, db) {
  const sp = url.searchParams;
  const queryId = sp.get("id");

  if (pathId !== null && queryId !== null && queryId !== "" && queryId !== pathId) {
    return errorResponse(400, "id_mismatch", "path id and query id do not match");
  }

  const filterId = pathId ?? (queryId !== null && queryId !== "" ? queryId.trim() : null);
  const prefixParam = sp.get("prefix") ?? sp.get("group");
  let filterPrefix = null;
  if (prefixParam !== null && prefixParam !== "") {
    const norm = normalizePrefix(prefixParam);
    if (!norm.ok) return errorResponse(400, "invalid_prefix", norm.detail);
    filterPrefix = norm.value;
  }

  const includeRecalled = parseBoolParam(sp.get("include_recalled"));

  let limit = DEFAULT_LIMIT;
  if (sp.has("limit")) {
    const parsed = Number(sp.get("limit"));
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_LIMIT) {
      return errorResponse(400, "invalid_param", `limit must be an integer in 1..${MAX_LIMIT}`);
    }
    limit = parsed;
  }

  let offset = 0;
  if (sp.has("offset")) {
    const parsed = Number(sp.get("offset"));
    if (!Number.isInteger(parsed) || parsed < 0) {
      return errorResponse(400, "invalid_param", "offset must be a non-negative integer");
    }
    offset = parsed;
  }

  const before = parseTimestampParam(sp.get("before"), "before");
  if (!before.ok) return errorResponse(400, "invalid_param", before.detail);

  const after = parseTimestampParam(sp.get("after"), "after");
  if (!after.ok) return errorResponse(400, "invalid_param", after.detail);

  const author = sp.get("author");

  const conditions = [];
  const binds = [];

  if (!includeRecalled) conditions.push("recalled_at IS NULL");
  if (filterId !== null) {
    conditions.push("id = ?");
    binds.push(filterId);
  }
  if (filterPrefix !== null) {
    conditions.push("id >= ? AND id < ?");
    binds.push(filterPrefix, prefixUpperBound(filterPrefix));
  }
  if (before.value !== null) {
    conditions.push("created_at < ?");
    binds.push(before.value);
  }
  if (after.value !== null) {
    conditions.push("created_at > ?");
    binds.push(after.value);
  }
  if (author !== null && author !== "") {
    conditions.push("author = ?");
    binds.push(author);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

  const [countRows, rows] = await db.batch([
    { sql: `SELECT COUNT(*) AS total FROM messages ${whereClause}`, params: binds },
    {
      sql: `SELECT seq, msg_id, id, content, author, meta, created_at, recalled_at
            FROM messages
            ${whereClause}
            ORDER BY created_at DESC, seq DESC
            LIMIT ? OFFSET ?`,
      params: [...binds, limit, offset],
    },
  ]);

  const total = Number(countRows?.[0]?.total ?? 0);

  const resp = {
    ok: true,
    count: rows.length,
    total,
    limit,
    offset,
    data: rows.map(formatRow),
  };
  if (filterId !== null) resp.id = filterId;
  if (filterPrefix !== null) resp.prefix = filterPrefix;
  if (auth.prefix !== null) resp.write_scope = auth.prefix;
  return jsonResponse(resp);
}

async function handleRecall(request, url, routeId, routeMsgId, auth, db) {
  const bodyRead = await readBodyText(request);
  if (!bodyRead.ok) return errorResponse(bodyRead.status, bodyRead.error);

  const sp = url.searchParams;
  const rawText = bodyRead.text.trim();
  let payload = {};

  if (rawText.length > 0) {
    try {
      const parsed = JSON.parse(rawText);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return errorResponse(400, "invalid_json", "JSON body must be an object");
      }
      payload = parsed;
    } catch {
      return errorResponse(400, "invalid_json", "failed to parse JSON body");
    }
  }

  let msgId = routeMsgId ?? null;
  if (payload.msg_id !== undefined && payload.msg_id !== null) {
    if (typeof payload.msg_id !== "string") {
      return errorResponse(400, "invalid_msg_id", "msg_id must be a string");
    }
    const bodyMsgId = payload.msg_id.trim();
    if (msgId !== null && bodyMsgId !== msgId) {
      return errorResponse(400, "msg_id_mismatch", "path msg_id and body msg_id do not match");
    }
    msgId = bodyMsgId;
  } else if (msgId === null && sp.get("msg_id")) {
    msgId = sp.get("msg_id").trim();
  }

  if (!msgId) {
    return errorResponse(400, "missing_msg_id", "msg_id is required to recall a message");
  }

  let scopeId = routeId ?? null;
  if (payload.id !== undefined && payload.id !== null) {
    if (typeof payload.id !== "string") {
      return errorResponse(400, "invalid_id", "id must be a string");
    }
    const bodyId = payload.id.trim();
    if (scopeId !== null && bodyId !== scopeId) {
      return errorResponse(400, "id_mismatch", "path id and body id do not match");
    }
    scopeId = bodyId;
  } else if (scopeId === null && sp.get("id")) {
    scopeId = sp.get("id").trim();
  }

  if (auth.prefix !== null && scopeId !== null && !scopeId.startsWith(auth.prefix)) {
    return errorResponse(
      403,
      "forbidden",
      `subkey is scoped to prefix '${auth.prefix}' and cannot recall id '${scopeId}'`
    );
  }

  const purge =
    payload.purge !== undefined ? parseBoolParam(payload.purge) : parseBoolParam(sp.get("purge"));

  const whereParts = ["msg_id = ?"];
  const selectBinds = [msgId];
  if (scopeId !== null) {
    whereParts.push("id = ?");
    selectBinds.push(scopeId);
  } else if (auth.prefix !== null) {
    whereParts.push("id >= ? AND id < ?");
    selectBinds.push(auth.prefix, prefixUpperBound(auth.prefix));
  }

  const existing = await db.first(
    `SELECT seq, msg_id, id, content, author, meta, created_at, recalled_at
     FROM messages
     WHERE ${whereParts.join(" AND ")}`,
    selectBinds
  );

  if (!existing) return errorResponse(404, "not_found", "message not found");

  if (purge) {
    await db.run("DELETE FROM messages WHERE msg_id = ?", [msgId]);
    return jsonResponse({
      ok: true,
      recalled: true,
      purged: true,
      msg_id: existing.msg_id,
      id: existing.id,
    });
  }

  if (existing.recalled_at !== null && existing.recalled_at !== undefined) {
    return jsonResponse({
      ok: true,
      recalled: true,
      already_recalled: true,
      data: formatRow(existing),
    });
  }

  const now = Date.now();
  await db.run("UPDATE messages SET recalled_at = ? WHERE msg_id = ?", [now, msgId]);

  return jsonResponse({
    ok: true,
    recalled: true,
    already_recalled: false,
    data: formatRow({ ...existing, recalled_at: now }),
  });
}

async function handlePost(request, url, pathId, auth, db) {
  const bodyRead = await readBodyText(request);
  if (!bodyRead.ok) return errorResponse(bodyRead.status, bodyRead.error);

  const rawText = bodyRead.text;
  const contentType = (request.headers.get("Content-Type") || "").toLowerCase();
  const sp = url.searchParams;

  let payload = null;
  if (contentType.includes("application/json")) {
    try {
      const parsed = JSON.parse(rawText);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return errorResponse(400, "invalid_json", "JSON body must be an object");
      }
      payload = parsed;
    } catch {
      return errorResponse(400, "invalid_json", "failed to parse JSON body");
    }
  } else {
    const trimmed = rawText.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (
          parsed &&
          typeof parsed === "object" &&
          !Array.isArray(parsed) &&
          ("content" in parsed || "message" in parsed || "text" in parsed || "id" in parsed)
        ) {
          payload = parsed;
        }
      } catch {
        // Treat non-JSON brace text as plain text content.
      }
    }
  }

  let id = pathId ?? null;
  let content;
  let author = sp.get("author");
  let meta = null;

  if (payload !== null) {
    if (payload.id !== undefined && payload.id !== null) {
      if (typeof payload.id !== "string") {
        return errorResponse(400, "invalid_id", "id must be a string");
      }
      const bodyId = payload.id.trim();
      if (id !== null && bodyId !== id) {
        return errorResponse(400, "id_mismatch", "path id and body id do not match");
      }
      id = bodyId;
    } else if (id === null && sp.get("id")) {
      id = sp.get("id").trim();
    }

    content = payload.content ?? payload.message ?? payload.text;
    if (payload.author !== undefined && payload.author !== null) {
      if (typeof payload.author !== "string") {
        return errorResponse(400, "invalid_author", "author must be a string");
      }
      author = payload.author;
    }
    if (payload.meta !== undefined && payload.meta !== null) {
      const serialized = JSON.stringify(payload.meta);
      if (serialized.length > MAX_META_CHARS) {
        return errorResponse(400, "invalid_meta", `meta exceeds ${MAX_META_CHARS} chars`);
      }
      meta = serialized;
    }
  } else {
    if (id === null && sp.get("id")) {
      id = sp.get("id").trim();
    }
    content = rawText;
  }

  if (id === null || id === "") {
    if (auth.prefix !== null) {
      return errorResponse(
        403,
        "forbidden",
        `subkey requires an explicit id starting with '${auth.prefix}'`
      );
    }
    id = DEFAULT_ID;
  } else {
    id = id.trim();
  }

  const idErr = validateId(id);
  if (idErr) return errorResponse(400, "invalid_id", idErr);

  if (auth.prefix !== null && !id.startsWith(auth.prefix)) {
    return errorResponse(
      403,
      "forbidden",
      `subkey is scoped to prefix '${auth.prefix}'; id '${id}' is not allowed`
    );
  }

  if (typeof content !== "string" || content.length === 0) {
    return errorResponse(400, "invalid_content", "content must be a non-empty string");
  }
  if (content.length > MAX_CONTENT_CHARS) {
    return errorResponse(400, "invalid_content", `content exceeds ${MAX_CONTENT_CHARS} chars`);
  }

  if (author !== null && author !== undefined) {
    author = author.trim();
    if (author.length === 0) {
      author = null;
    } else if (author.length > MAX_AUTHOR_CHARS) {
      return errorResponse(400, "invalid_author", `author exceeds ${MAX_AUTHOR_CHARS} chars`);
    }
  } else {
    author = null;
  }

  const msgId = crypto.randomUUID();
  const now = Date.now();

  await db.run(
    `INSERT INTO messages (msg_id, id, content, author, meta, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [msgId, id, content, author, meta, now]
  );

  const created = await db.first(
    "SELECT seq, msg_id, id, content, author, meta, created_at, recalled_at FROM messages WHERE msg_id = ?",
    [msgId]
  );

  return jsonResponse({ ok: true, data: formatRow(created) }, 201);
}

/**
 * Runtime-agnostic request handler shared by Cloudflare Workers and Node.js server.
 */
export async function handleRequest(request, env, db) {
  try {
    const method = request.method.toUpperCase();

    if (method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (method !== "GET" && method !== "POST") {
      return errorResponse(405, "method_not_allowed", "only GET and POST are supported", {
        Allow: "GET, POST, OPTIONS",
      });
    }

    const url = new URL(request.url);
    const route = parseRoute(url.pathname);

    if (route.type === "health" && method === "GET") {
      return jsonResponse({ ok: true, service: "keyvalue-board" });
    }

    if (route.type === "board" && method === "GET") {
      return htmlResponse(renderTemplate(BOARD_HTML, url, env, true));
    }

    if (route.type === "docs_html" && method === "GET") {
      return htmlResponse(renderTemplate(DOCS_HTML, url, env, true));
    }

    if (route.type === "docs_md" && method === "GET") {
      return markdownResponse(renderTemplate(DOCS_MD, url, env, false));
    }

    if (
      route.type === "all" &&
      method === "GET" &&
      url.pathname === "/" &&
      url.search === "" &&
      !extractToken(request) &&
      (request.headers.get("Accept") || "").includes("text/html")
    ) {
      return htmlResponse(renderTemplate(HOME_HTML, url, env, true));
    }

    const auth = await authenticate(request, env, db);
    if (!auth.ok) {
      return errorResponse(auth.status, auth.error, undefined, {
        "WWW-Authenticate": 'Bearer realm="keyvalue-board"',
      });
    }

    if (route.type === "bad_encoding") {
      return errorResponse(400, "invalid_path", "malformed URL encoding");
    }
    if (
      route.type === "not_found" ||
      route.type === "health" ||
      route.type === "board" ||
      route.type === "docs_html" ||
      route.type === "docs_md"
    ) {
      return errorResponse(404, "not_found");
    }

    if (route.type === "subkeys" || route.type === "subkeys_revoke") {
      if (route.type === "subkeys") {
        if (method === "GET") return await handleGetSubkeys(url, auth, db);
        return await handleCreateSubkey(request, url, auth, db);
      }
      if (method !== "POST") {
        return errorResponse(405, "method_not_allowed", "use POST to revoke a subkey", {
          Allow: "POST, OPTIONS",
        });
      }
      return await handleRevokeSubkey(request, url, route.keyId, auth, db);
    }

    if (route.type === "ids") {
      if (method !== "GET") {
        return errorResponse(405, "method_not_allowed", "use GET to list ids", {
          Allow: "GET, OPTIONS",
        });
      }
      return await handleGetIds(url, auth, db);
    }

    if (route.type === "recall") {
      if (method !== "POST") {
        return errorResponse(405, "method_not_allowed", "use POST to recall a message", {
          Allow: "POST, OPTIONS",
        });
      }
      return await handleRecall(request, url, route.id, route.msgId, auth, db);
    }

    const pathId = route.type === "channel" ? route.id : null;
    if (method === "GET") {
      return await handleGet(url, pathId, auth, db);
    }
    return await handlePost(request, url, pathId, auth, db);
  } catch (err) {
    return errorResponse(500, "internal_error", String(err?.message || err));
  }
}
