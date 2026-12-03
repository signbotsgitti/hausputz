import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { freshDb, rpc, kaiToken, SCHEMA } from "./_pg.mjs";

const today = (db) => db.query("select public.app_today()::text as d").then((r) => r.rows[0].d);

test("Schema ist idempotent und legt Startdaten nur einmal an", async () => {
  const db = await freshDb();
  await db.exec(readFileSync(SCHEMA, "utf8"));
  const persons = await db.query("select count(*)::int as n from public.persons");
  assert.equal(persons.rows[0].n, 1);
  const items = await db.query("select count(*)::int as n from public.items");
  assert.equal(items.rows[0].n, 23);
  const rooms = await db.query("select count(*)::int as n from public.rooms");
  assert.equal(rooms.rows[0].n, 10);
});

test("RLS aktiv, keine Policies, anon hat keine Tabellenrechte", async () => {
  const db = await freshDb();
  const rls = await db.query("select relname from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity");
  assert.deepEqual(rls.rows, []);
  const pol = await db.query("select count(*)::int as n from pg_policies where schemaname = 'public'");
  assert.equal(pol.rows[0].n, 0);
  const priv = await db.query("select count(*)::int as n from information_schema.role_table_grants where grantee in ('anon','authenticated') and table_schema = 'public'");
  assert.equal(priv.rows[0].n, 0);
  const fns = await db.query("select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and has_function_privilege('anon', p.oid, 'execute') order by 1");
  assert.ok(fns.rows.every((r) => r.proname.startsWith("api_")), "anon darf nur api_* ausführen");
  assert.ok(fns.rows.some((r) => r.proname === "api_ping"));
  assert.equal(fns.rows.some((r) => r.proname === "app_me"), false);
});

test("Token-Prüfung: ungültig, unbekannt, deaktiviert", async () => {
  const db = await freshDb();
  await assert.rejects(rpc(db, "api_state", { p_token: "x" }), (e) => e.status === 401);
  await assert.rejects(rpc(db, "api_state", { p_token: "00000000000000000000000000000000" }), (e) => e.status === 401);
  const tok = await kaiToken(db);
  const state = await rpc(db, "api_state", { p_token: tok });
  assert.equal(state.me.name, "Kai");
  assert.equal(state.settings.start_person_id, state.me.id);
  assert.match(state.settings.start_monday, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(state.rooms[0].is_whole_home);
  assert.ok(state.items.every((i) => i.turnus && i.turnus.n > 0), "alle Startbauteile haben einen Turnus");
  assert.deepEqual(state.items.find((i) => i.name === "Müll runterbringen").turnus, { n: 3, unit: "days" });
  assert.equal(state.items.filter((i) => i.name === "Vorhänge waschen").length, 1);
  assert.ok(state.items.some((i) => i.name === "Matratze und Rahmen saugen"));
  // Einladen und deaktivieren
  const inv = await rpc(db, "api_invite", { p_token: tok, p_name: "Christina" });
  assert.match(inv.token, /^[0-9a-f]{32}$/);
  assert.equal((await rpc(db, "api_state", { p_token: inv.token })).me.name, "Christina");
  await assert.rejects(rpc(db, "api_invite", { p_token: tok, p_name: "christina" }), (e) => e.status === 409);
  await rpc(db, "api_person_action", { p_token: tok, p_id: inv.id, p_action: "deactivate" });
  await assert.rejects(rpc(db, "api_state", { p_token: inv.token }), (e) => e.status === 403);
  await rpc(db, "api_person_action", { p_token: tok, p_id: inv.id, p_action: "activate" });
  const re = await rpc(db, "api_person_action", { p_token: tok, p_id: inv.id, p_action: "regenerate" });
  assert.notEqual(re.token, inv.token);
  await assert.rejects(rpc(db, "api_state", { p_token: inv.token }), (e) => e.status === 401);
  assert.equal((await rpc(db, "api_state", { p_token: re.token })).me.name, "Christina");
  await assert.rejects(rpc(db, "api_person_action", { p_token: tok, p_id: state.me.id, p_action: "deactivate" }), (e) => e.status === 400);
});

test("Erledigen, bearbeiten, rückgängig, verschieben", async () => {
  const db = await freshDb();
  const tok = await kaiToken(db);
  const d = await today(db);
  let st = await rpc(db, "api_state", { p_token: tok });
  const item = st.items.find((i) => i.name === "Böden saugen");
  st = await rpc(db, "api_save_item", { p_token: tok, p_id: item.id, p_name: item.name, p_room_id: item.room_id, p_turnus_n: 2, p_turnus_unit: "weeks" });
  assert.deepEqual(st.items.find((i) => i.id === item.id).turnus, { n: 2, unit: "weeks" });

  // Verschieben nur auf kommenden Montag
  await assert.rejects(rpc(db, "api_postpone", { p_token: tok, p_item_id: item.id, p_until: "2020-01-06" }), (e) => e.status === 400);
  const nextMonday = (await db.query("select (public.app_today() + (8 - extract(isodow from public.app_today())::int))::text as d")).rows[0].d;
  st = await rpc(db, "api_postpone", { p_token: tok, p_item_id: item.id, p_until: nextMonday });
  assert.equal(st.items.find((i) => i.id === item.id).postponed_until, nextMonday);
  assert.equal(st.items.find((i) => i.id === item.id).postpone_count, 1);

  // Erledigen hebt Verschiebung auf
  st = await rpc(db, "api_complete", { p_token: tok, p_item_id: item.id });
  const it = st.items.find((i) => i.id === item.id);
  assert.equal(it.postponed_until, null);
  assert.equal(it.postpone_count, 1); // Zähler bleibt als Hinweis
  assert.equal(st.completions.length, 1);
  assert.equal(st.completions[0].done_on, d);
  assert.equal(st.completions[0].person_id, st.me.id);

  // Kein Datum in der Zukunft
  await assert.rejects(rpc(db, "api_complete", { p_token: tok, p_item_id: item.id, p_done_on: "2999-01-01" }), (e) => e.status === 400);
  await assert.rejects(rpc(db, "api_edit_completion", { p_token: tok, p_id: st.completions[0].id, p_done_on: "2999-01-01", p_person_id: st.me.id }), (e) => e.status === 400);
  st = await rpc(db, "api_edit_completion", { p_token: tok, p_id: st.completions[0].id, p_done_on: "2026-01-05", p_person_id: st.me.id });
  assert.equal(st.completions[0].done_on, "2026-01-05");

  st = await rpc(db, "api_complete", { p_token: tok, p_item_id: item.id, p_done_on: "2026-02-01" });
  assert.equal(st.completions.length, 2);
  st = await rpc(db, "api_undo_completion", { p_token: tok, p_item_id: item.id });
  assert.deepEqual(st.completions.map((c) => c.done_on), ["2026-01-05"]);
  st = await rpc(db, "api_undo_completion", { p_token: tok, p_item_id: item.id });
  assert.equal(st.completions.length, 0);
  await assert.rejects(rpc(db, "api_undo_completion", { p_token: tok, p_item_id: item.id }), (e) => e.status === 404);
});

test("Bauteile, Räume, Abwesenheiten, Einstellungen, Festschreiben", async () => {
  const db = await freshDb();
  const tok = await kaiToken(db);
  let st = await rpc(db, "api_state", { p_token: tok });
  const kueche = st.rooms.find((r) => r.name === "Küche");

  // Bauteil mit "zuletzt erledigt am"
  st = await rpc(db, "api_save_item", { p_token: tok, p_id: null, p_name: "  Dunstabzug  ", p_room_id: kueche.id, p_turnus_n: 3, p_turnus_unit: "months", p_last_done_on: "2026-11-01" });
  const neu = st.items.find((i) => i.name === "Dunstabzug");
  assert.ok(neu);
  assert.equal(st.completions.find((c) => c.item_id === neu.id).done_on, "2026-11-01");
  await assert.rejects(rpc(db, "api_save_item", { p_token: tok, p_id: null, p_name: "X", p_room_id: kueche.id, p_turnus_n: 3 }), (e) => e.status === 400);
  await assert.rejects(rpc(db, "api_save_item", { p_token: tok, p_id: null, p_name: "X", p_room_id: kueche.id, p_turnus_n: 0, p_turnus_unit: "days" }), (e) => e.status === 400);
  await assert.rejects(rpc(db, "api_save_item", { p_token: tok, p_id: null, p_name: "", p_room_id: kueche.id }), (e) => e.status === 400);
  st = await rpc(db, "api_save_item", { p_token: tok, p_id: neu.id, p_name: "Dunstabzug", p_room_id: kueche.id, p_archived: true });
  assert.equal(st.items.find((i) => i.id === neu.id).archived, true);
  assert.equal(st.items.find((i) => i.id === neu.id).turnus, null);

  // Räume
  st = await rpc(db, "api_save_room", { p_token: tok, p_id: null, p_name: "Abstellraum" });
  const ar = st.rooms.find((r) => r.name === "Abstellraum");
  assert.ok(ar.sort > 9);
  await assert.rejects(rpc(db, "api_save_room", { p_token: tok, p_id: null, p_name: "küche" }), (e) => e.status === 409);
  st = await rpc(db, "api_save_room", { p_token: tok, p_id: ar.id, p_name: "Abstellkammer" });
  assert.ok(st.rooms.some((r) => r.name === "Abstellkammer"));

  // Abwesenheiten
  const chris = await rpc(db, "api_invite", { p_token: tok, p_name: "Christina" });
  st = await rpc(db, "api_save_absence", { p_token: tok, p_id: null, p_person_id: chris.id, p_from: "2026-12-14", p_to: "2026-12-20" });
  assert.equal(st.absences.length, 1);
  await assert.rejects(rpc(db, "api_save_absence", { p_token: tok, p_id: null, p_person_id: chris.id, p_from: "2026-12-20", p_to: "2026-12-14" }), (e) => e.status === 400);
  st = await rpc(db, "api_save_absence", { p_token: chris.token, p_id: st.absences[0].id, p_person_id: st.me.id, p_from: "2026-12-14", p_to: "2026-12-17" });
  assert.equal(st.absences[0].person_id, st.persons.find((p) => p.name === "Kai").id);
  st = await rpc(db, "api_delete_absence", { p_token: tok, p_id: st.absences[0].id });
  assert.equal(st.absences.length, 0);

  // Einstellungen: nur Montag
  await assert.rejects(rpc(db, "api_save_settings", { p_token: tok, p_start_monday: "2026-12-01", p_start_person_id: chris.id }), (e) => e.status === 400);
  st = await rpc(db, "api_save_settings", { p_token: tok, p_start_monday: "2026-11-30", p_start_person_id: chris.id });
  assert.deepEqual(st.settings, { start_monday: "2026-11-30", start_person_id: chris.id });

  // Festschreiben: nur Wochen vor der laufenden, keine Überschreibung
  const kai = st.me.id;
  st = await rpc(db, "api_freeze_weeks", { p_token: tok, p_weeks: JSON.stringify([{ week_start: "2026-11-23", person_id: kai }, { week_start: "2026-11-16", person_id: null }, { week_start: "2999-01-04", person_id: kai }]) });
  assert.deepEqual(st.frozen, { "2026-11-23": kai, "2026-11-16": null });
  st = await rpc(db, "api_freeze_weeks", { p_token: tok, p_weeks: JSON.stringify([{ week_start: "2026-11-23", person_id: chris.id }]) });
  assert.equal(st.frozen["2026-11-23"], kai);
  // Neuer Startmontag löscht Festschreibungen ab diesem Datum
  st = await rpc(db, "api_save_settings", { p_token: tok, p_start_monday: "2026-11-23", p_start_person_id: kai });
  assert.deepEqual(st.frozen, { "2026-11-16": null });

  // Ping ohne Token
  const ping = await rpc(db, "api_ping");
  assert.equal(ping.ok, true);
});
