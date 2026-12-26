import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { handleRequest } from "../core/app.js";
import { openSqliteAdapter } from "./sqlite-adapter.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA_PATH = path.resolve(__dirname, "../core/schema.sql");
const MAX_WIRE_BYTES = 600 * 1024; // Slightly above app's 512 KB cap so app returns clean 413 JSON

function loadDotEnv(envFile) {
  if (!fs.existsSync(envFile)) return;
  const lines = fs.readFileSync(envFile, "utf-8").split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

function readNodeBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let overflow = false;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_WIRE_BYTES) {
        overflow = true;
        req.destroy();
        resolve({ overflow: true });
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!overflow) resolve({ overflow: false, body: Buffer.concat(chunks) });
    });
    req.on("error", (err) => {
      if (!overflow) reject(err);
    });
  });
}

export function createBoardServer(options = {}) {
  const dbPath = options.dbPath ?? process.env.DB_PATH ?? path.resolve(__dirname, "data/board.db");
  const env = {
    AUTH_TOKEN: options.authToken ?? process.env.AUTH_TOKEN ?? "",
    SITE_NAME: options.siteName ?? process.env.SITE_NAME ?? "",
  };
  const db = openSqliteAdapter(dbPath, SCHEMA_PATH);

  const server = http.createServer(async (req, res) => {
    try {
      const proto =
        (req.headers["x-forwarded-proto"] || "").toString().split(",")[0].trim() || "http";
      const host =
        (req.headers["x-forwarded-host"] || req.headers.host || "localhost").toString().split(",")[0].trim();
      const url = `${proto}://${host}${req.url || "/"}`;

      const method = (req.method || "GET").toUpperCase();
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) headers.set(k, v.join(", "));
        else headers.set(k, v);
      }

      let body;
      if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
        const read = await readNodeBody(req);
        if (read.overflow) {
          res.writeHead(413, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: "payload_too_large" }));
          return;
        }
        body = read.body;
      }

      const webReq = new Request(url, { method, headers, body });
      const webRes = await handleRequest(webReq, env, db);

      const outHeaders = {};
      webRes.headers.forEach((val, key) => {
        outHeaders[key] = val;
      });
      res.writeHead(webRes.status, outHeaders);
      const buf = Buffer.from(await webRes.arrayBuffer());
      res.end(buf);
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: "internal_error", detail: String(err?.message || err) }));
      }
    }
  });

  server.on("close", () => {
    try {
      db.close();
    } catch {}
  });

  return server;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  loadDotEnv(path.resolve(__dirname, ".env"));
  const port = Number(process.env.PORT || 8787);
  const host = process.env.HOST || "0.0.0.0";
  const dbPath = process.env.DB_PATH || path.resolve(__dirname, "data/board.db");

  if (!process.env.AUTH_TOKEN || !process.env.AUTH_TOKEN.trim()) {
    console.error("ERROR: AUTH_TOKEN is not set. Run ./install.sh or set AUTH_TOKEN in server/.env");
    process.exit(1);
  }

  const server = createBoardServer({ dbPath });
  server.listen(port, host, () => {
    console.log(`[keyvalue-board] listening on http://${host}:${port} (db: ${dbPath})`);
  });

  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
