// Testhelfer: PGlite mit Schema laden und RPC wie PostgREST aufrufen (benannte Parameter).
import { PGlite } from "@electric-sql/pglite";
import { readFileSync, readdirSync } from "node:fs";

export const SCHEMA = new URL("../supabase/2026-12-03-schema.sql", import.meta.url);
/** Schema im Stand 1 (wie am 03.12.2026 ausgeliefert), nur für den Update-Test. */
export const SCHEMA_STAND1 = new URL("./fixtures/2026-12-03-schema-stand1.sql", import.meta.url);

/** Update-Skripte (Stand 1 -> 2 -> …) in Reihenfolge; zusammen müssen sie dasselbe ergeben wie SCHEMA. */
export const UPDATES = readdirSync(new URL("../supabase/", import.meta.url)).filter((f) => /-update-stand\d+\.sql$/.test(f)).sort()
  .map((f) => new URL(`../supabase/${f}`, import.meta.url));

/** Identische Kopie einer Datenbank (samt Rollen, Daten und Tokens). */
export async function cloneDb(db) {
  const copy = new PGlite({ loadDataDir: await db.dumpDataDir("none") });
  await copy.waitReady;
  return copy;
}

/** Leere Datenbank mit den Rollen, die es bei Supabase gibt. */
export async function emptyDb() {
  const db = new PGlite();
  await db.exec("do $$ begin if not exists (select 1 from pg_roles where rolname='anon') then create role anon nologin; end if; if not exists (select 1 from pg_roles where rolname='authenticated') then create role authenticated nologin; end if; end $$;");
  return db;
}

export async function freshDb(seedSql = "") {
  const db = await emptyDb();
  await db.exec(readFileSync(SCHEMA, "utf8"));
  if (seedSql) await db.exec(seedSql);
  return db;
}

/** Ruft eine api_*-Funktion wie PostgREST auf. Wirft {status, message} bei PTxxx-Fehlern. */
export async function rpc(db, fn, params = {}) {
  if (!/^api_[a-z_]+$/.test(fn)) { const e = new Error("Unbekannte Funktion"); e.status = 404; throw e; }
  const keys = Object.keys(params);
  const args = keys.map((k, i) => `${k} := $${i + 1}`).join(", ");
  try {
    const r = await db.query(`select public.${fn}(${args}) as result`, keys.map((k) => params[k]));
    return r.rows[0].result;
  } catch (err) {
    const code = err.code ?? "";
    const e = new Error(err.message?.replace(/^.*?error:\s*/i, "") ?? String(err));
    e.status = /^PT\d{3}$/.test(code) ? Number(code.slice(2)) : 400;
    e.code = code;
    throw e;
  }
}

export async function kaiToken(db) {
  return (await db.query("select token from public.persons where name = 'Kai'")).rows[0].token;
}
