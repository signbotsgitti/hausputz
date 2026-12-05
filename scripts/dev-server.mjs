// Lokaler Dev-Server ohne Supabase: statische Dateien aus public/ + RPC-Endpunkte wie PostgREST auf PGlite.
// Start: node scripts/dev-server.mjs [port]   -> Link mit Token steht in der Konsole.
// Optional: DEV_TODAY=2026-12-16 setzt das Datum der Datenbank (app_today) für Tests.
//           DEV_SCHEMA=test/fixtures/2026-12-03-schema-stand1.sql startet mit einem anderen (älteren) Schema.
//           DEV_SQL=datei.sql lädt danach zusätzliches SQL (z. B. Testdaten).
//           DEV_ROOT=/pfad/ liefert die App aus einem anderen Ordner (Kopie von public/, um ein Update nachzustellen).
//           DEV_CACHE="max-age=600" setzt den Cache-Control der App-Dateien wie bei GitHub Pages (Standard: no-store).
import { createServer } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { PGlite } from "@electric-sql/pglite";

const PORT = Number(process.argv[2] ?? 8788);
const ROOT = process.env.DEV_ROOT ?? new URL("../public/", import.meta.url).pathname;
const MIME = { ".html": "text/html; charset=utf-8", ".js": "application/javascript", ".css": "text/css", ".json": "application/json", ".webmanifest": "application/manifest+json", ".png": "image/png", ".svg": "image/svg+xml" };

const db = new PGlite();
await db.exec("do $$ begin if not exists (select 1 from pg_roles where rolname='anon') then create role anon nologin; end if; if not exists (select 1 from pg_roles where rolname='authenticated') then create role authenticated nologin; end if; end $$;");
await db.exec(readFileSync(process.env.DEV_SCHEMA ?? new URL("../supabase/2026-12-03-schema.sql", import.meta.url), "utf8"));
if (process.env.DEV_TODAY) {
  await db.exec(`create or replace function public.app_today() returns date language sql stable as $$ select date '${process.env.DEV_TODAY}' $$;`);
  console.log(`Datenbank-Datum: ${process.env.DEV_TODAY}`);
}
if (process.env.DEV_SQL && existsSync(process.env.DEV_SQL)) { await db.exec(readFileSync(process.env.DEV_SQL, "utf8")); console.log(`Zusatz-SQL geladen: ${process.env.DEV_SQL}`); }
const kai = (await db.query("select token from public.persons where name = 'Kai'")).rows[0]?.token;

async function rpc(fn, params) {
  if (!/^api_[a-z_]+$/.test(fn)) return [404, { message: "Unbekannte Funktion" }];
  const keys = Object.keys(params ?? {});
  try {
    const r = await db.query(`select public.${fn}(${keys.map((k, i) => `${k} := $${i + 1}`).join(", ")}) as result`, keys.map((k) => (typeof params[k] === "object" && params[k] !== null ? JSON.stringify(params[k]) : params[k])));
    return [200, r.rows[0].result];
  } catch (err) {
    const code = err.code ?? "";
    return [/^PT\d{3}$/.test(code) ? Number(code.slice(2)) : 400, { message: err.message?.replace(/^.*?error:\s*/i, ""), code }];
  }
}

createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const send = (status, body, type = "application/json") => { res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" }); res.end(body); };
  if (url.pathname.startsWith("/rest/v1/rpc/") && req.method === "POST") {
    let raw = ""; for await (const c of req) raw += c;
    const [status, body] = await rpc(url.pathname.slice("/rest/v1/rpc/".length), raw ? JSON.parse(raw) : {});
    console.log(`${req.method} ${url.pathname} ${status}`);
    return send(status, JSON.stringify(body));
  }
  if (url.pathname === "/config.js") return send(200, 'export const SUPABASE_URL = ""; export const SUPABASE_ANON_KEY = "dev";', MIME[".js"]);
  let file = normalize(join(ROOT, decodeURIComponent(url.pathname)));
  if (!file.startsWith(ROOT)) return send(403, "forbidden", "text/plain");
  if (file.endsWith("/")) file += "index.html";
  if (!existsSync(file)) return send(404, "not found", "text/plain");
  res.writeHead(200, { "Content-Type": MIME[extname(file)] ?? "application/octet-stream", "Cache-Control": process.env.DEV_CACHE ?? "no-store" });
  res.end(readFileSync(file));
}).listen(PORT, () => console.log(`Dev-Server: http://localhost:${PORT}/?u=${kai}`));
