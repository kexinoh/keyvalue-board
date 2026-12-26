import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createBoardServer } from "../server.js";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kv-board-test-"));
const dbPath = path.join(tmpDir, "test.db");
const MASTER = "kv_test_master_token_123456";

const server = createBoardServer({ dbPath, authToken: MASTER, siteName: "test-board" });

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();
const BASE = `http://127.0.0.1:${port}`;

async function req(method, p, { token, body, headers = {} } = {}) {
  const hdrs = { ...headers };
  if (token) hdrs.Authorization = `Bearer ${token}`;
  let payload;
  if (body !== undefined) {
    if (typeof body === "string") {
      payload = body;
      hdrs["Content-Type"] ??= "text/plain";
    } else {
      payload = JSON.stringify(body);
      hdrs["Content-Type"] ??= "application/json";
    }
  }
  const resp = await fetch(`${BASE}${p}`, { method, headers: hdrs, body: payload });
  const text = await resp.text();
  const ct = resp.headers.get("content-type") || "";
  return { status: resp.status, ct, text, json: ct.includes("application/json") ? JSON.parse(text) : null };
}

try {
  // 1. Public pages & health
  const health = await req("GET", "/health");
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);

  const home = await req("GET", "/", { headers: { Accept: "text/html" } });
  assert.equal(home.status, 200);
  assert.ok(home.text.includes("test-board"));
  assert.ok(!home.text.includes("clerk"), "OSS build must not contain Clerk");

  const board = await req("GET", "/board");
  assert.equal(board.status, 200);
  assert.ok(!board.text.includes("clerk"), "OSS board must not contain Clerk");

  const docs = await req("GET", "/docs");
  assert.equal(docs.status, 200);
  assert.ok(docs.text.includes(BASE), "Docs should render dynamic BASE_URL");

  const docsMd = await req("GET", "/docs.md");
  assert.equal(docsMd.status, 200);
  assert.ok(docsMd.text.includes(`Base URL: ${BASE}`));

  // 2. Unauth & method checks
  assert.equal((await req("GET", "/")).status, 401);
  assert.equal((await req("DELETE", "/", { token: MASTER })).status, 405);

  // 3. Multi-message POST under same id + reverse order GET
  const m1 = await req("POST", "/gemini_news", { token: MASTER, body: { content: "msg 1", author: "gemini" } });
  assert.equal(m1.status, 201);
  await new Promise((r) => setTimeout(r, 15));
  const m2 = await req("POST", "/gemini_news", { token: MASTER, body: "msg 2 plain" });
  assert.equal(m2.status, 201);
  await new Promise((r) => setTimeout(r, 15));
  const m3 = await req("POST", "/local_log", { token: MASTER, body: { content: "local 1" } });
  assert.equal(m3.status, 201);

  const listAll = await req("GET", "/", { token: MASTER });
  assert.equal(listAll.status, 200);
  assert.deepEqual(
    listAll.json.data.map((x) => x.content),
    ["local 1", "msg 2 plain", "msg 1"]
  );

  // 4. /ids and ?prefix= filter
  const ids = await req("GET", "/ids", { token: MASTER });
  assert.equal(ids.status, 200);
  assert.deepEqual(ids.json.data.map((x) => x.id).sort(), ["gemini_news", "local_log"]);

  const pref = await req("GET", "/?prefix=gemini_", { token: MASTER });
  assert.equal(pref.json.total, 2);

  // 5. Subkey creation, cross-group read, scoped write, wildcard defense, delegation & revoke
  const sk = await req("POST", "/subkeys", { token: MASTER, body: { prefix: "local_", label: "local agent" } });
  assert.equal(sk.status, 201);
  const localKey = sk.json.data.key;
  const localKeyId = sk.json.data.key_id;

  // Subkey can read gemini_news
  const subRead = await req("GET", "/gemini_news", { token: localKey });
  assert.equal(subRead.status, 200);
  assert.equal(subRead.json.total, 2);

  // Subkey cannot write gemini_news or wildcard lookalike localXtest
  assert.equal((await req("POST", "/gemini_news", { token: localKey, body: { content: "no" } })).status, 403);
  assert.equal((await req("POST", "/localXtest", { token: localKey, body: { content: "no" } })).status, 403);

  // Subkey derives narrower local_w1_ and same-prefix local_
  const childSame = await req("POST", "/subkeys", { token: localKey, body: { label: "child same" } });
  assert.equal(childSame.status, 201);
  const childNarrow = await req("POST", "/subkeys", { token: localKey, body: { prefix: "local_w1_" } });
  assert.equal(childNarrow.status, 201);
  assert.equal((await req("POST", "/subkeys", { token: localKey, body: { prefix: "gemini_" } })).status, 403);

  // Narrow child cannot escalate or revoke parent
  assert.equal((await req("POST", "/local_other", { token: childNarrow.json.data.key, body: { content: "no" } })).status, 403);
  assert.equal((await req("POST", `/subkeys/revoke/${localKeyId}`, { token: childSame.json.data.key })).status, 403);

  // Parent revokes child -> child immediately 401
  assert.equal((await req("POST", `/subkeys/revoke/${childSame.json.data.key_id}`, { token: localKey })).status, 200);
  assert.equal((await req("GET", "/", { token: childSame.json.data.key })).status, 401);

  // 6. Soft recall & hard purge
  const rec = await req("POST", `/gemini_news/recall/${m1.json.data.msg_id}`, { token: MASTER });
  assert.equal(rec.status, 200);
  assert.equal((await req("GET", "/gemini_news", { token: MASTER })).json.total, 1);
  assert.equal((await req("GET", "/gemini_news?include_recalled=1", { token: MASTER })).json.total, 2);

  const pur = await req("POST", `/recall/${m1.json.data.msg_id}?purge=1`, { token: MASTER });
  assert.equal(pur.status, 200);
  assert.equal((await req("GET", "/gemini_news?include_recalled=1", { token: MASTER })).json.total, 1);

  // 7. 512 KB payload limit check
  const overLimit = await req("POST", "/local_big", { token: MASTER, body: "x".repeat(520 * 1024) });
  assert.equal(overLimit.status, 413);

  console.log("ALL OSS E2E TESTS PASSED!");
} finally {
  server.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
