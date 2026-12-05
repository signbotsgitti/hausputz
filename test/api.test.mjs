import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { freshDb, emptyDb, cloneDb, rpc, kaiToken, SCHEMA, SCHEMA_STAND1, UPDATES } from "./_pg.mjs";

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

test("Doppelte Bauteile: zweites Anlegen, Umbenennen, Verschieben und Reaktivieren werden abgelehnt (409)", async () => {
  const db = await freshDb();
  const tok = await kaiToken(db);
  let st = await rpc(db, "api_state", { p_token: tok });
  assert.equal(st.schema, 2);
  const kueche = st.rooms.find((r) => r.name === "Küche");
  const bad = st.rooms.find((r) => r.name === "Badezimmer");
  const count = (state, name) => state.items.filter((i) => i.name.toLowerCase() === name.toLowerCase()).length;

  // Mehrfach dasselbe Anlegen (Mehrfachtipp, Wiederholung nach Funkloch): genau ein Bauteil entsteht
  st = await rpc(db, "api_save_item", { p_token: tok, p_id: null, p_name: "Spülmaschine reinigen", p_room_id: kueche.id });
  for (const name of ["Spülmaschine reinigen", "  spülmaschine   REINIGEN "]) {
    await assert.rejects(rpc(db, "api_save_item", { p_token: tok, p_id: null, p_name: name, p_room_id: kueche.id, p_last_done_on: "2026-11-01" }),
      (e) => e.status === 409 && /gibt es in diesem Raum schon/.test(e.message));
  }
  st = await rpc(db, "api_state", { p_token: tok });
  assert.equal(count(st, "Spülmaschine reinigen"), 1);
  assert.equal(st.completions.length, 0, "ein abgelehntes Anlegen hinterlässt auch keine Erledigung");
  const sp = st.items.find((i) => i.name === "Spülmaschine reinigen");

  // Gleicher Name in einem anderen Raum ist erlaubt
  st = await rpc(db, "api_save_item", { p_token: tok, p_id: null, p_name: "Spülmaschine reinigen", p_room_id: bad.id });
  assert.equal(count(st, "Spülmaschine reinigen"), 2);
  const imBad = st.items.find((i) => i.name === "Spülmaschine reinigen" && i.room_id === bad.id);
  // … aber nicht in denselben Raum verschieben oder auf einen vorhandenen Namen umbenennen
  await assert.rejects(rpc(db, "api_save_item", { p_token: tok, p_id: imBad.id, p_name: imBad.name, p_room_id: kueche.id }), (e) => e.status === 409);
  const muell = st.items.find((i) => i.name === "Mülleimer");
  await assert.rejects(rpc(db, "api_save_item", { p_token: tok, p_id: muell.id, p_name: "spülmaschine reinigen", p_room_id: kueche.id, p_turnus_n: 2, p_turnus_unit: "weeks" }), (e) => e.status === 409);
  st = await rpc(db, "api_state", { p_token: tok });
  assert.equal(st.items.find((i) => i.id === muell.id).name, "Mülleimer", "abgelehnte Änderung ändert nichts");

  // Bearbeiten des Bauteils selbst (gleicher Name) bleibt möglich
  st = await rpc(db, "api_save_item", { p_token: tok, p_id: sp.id, p_name: "Spülmaschine reinigen", p_room_id: kueche.id, p_turnus_n: 4, p_turnus_unit: "weeks" });
  assert.deepEqual(st.items.find((i) => i.id === sp.id).turnus, { n: 4, unit: "weeks" });

  // Archivierte zählen nicht: archivieren, neu anlegen, altes lässt sich dann nicht reaktivieren
  st = await rpc(db, "api_save_item", { p_token: tok, p_id: sp.id, p_name: sp.name, p_room_id: kueche.id, p_archived: true });
  st = await rpc(db, "api_save_item", { p_token: tok, p_id: null, p_name: "Spülmaschine reinigen", p_room_id: kueche.id });
  assert.equal(st.items.filter((i) => i.name === "Spülmaschine reinigen" && i.room_id === kueche.id && !i.archived).length, 1);
  await assert.rejects(rpc(db, "api_save_item", { p_token: tok, p_id: sp.id, p_name: sp.name, p_room_id: kueche.id, p_archived: false }), (e) => e.status === 409);

  // Die Sperre sitzt in der Datenbank selbst, nicht nur in der Funktion
  await assert.rejects(db.query("insert into public.items (name, room_id) values ('SPÜLMASCHINE REINIGEN', $1)", [kueche.id]), /items_room_name_once|duplicate key/);
});

test("Erledigen: dieselbe Erledigung (Bauteil, Person, Tag) entsteht nur einmal", async () => {
  const db = await freshDb();
  const tok = await kaiToken(db);
  let st = await rpc(db, "api_state", { p_token: tok });
  const item = st.items.find((i) => i.name === "Böden saugen");
  const chris = await rpc(db, "api_invite", { p_token: tok, p_name: "Christina" });
  for (let i = 0; i < 3; i++) st = await rpc(db, "api_complete", { p_token: tok, p_item_id: item.id });
  assert.equal(st.completions.length, 1);
  st = await rpc(db, "api_complete", { p_token: tok, p_item_id: item.id, p_done_on: "2026-11-20" });
  st = await rpc(db, "api_complete", { p_token: tok, p_item_id: item.id, p_person_id: chris.id });
  assert.equal(st.completions.length, 3, "anderer Tag und andere Person sind eigene Erledigungen");
  st = await rpc(db, "api_undo_completion", { p_token: tok, p_item_id: item.id });
  assert.equal(st.completions.length, 2, "ein Rückgängig genügt");
});

test("Anleitung: eintragen, ändern, entfernen; Zeilenumbrüche bleiben; Länge und Bauteil werden geprüft", async () => {
  const db = await freshDb();
  const tok = await kaiToken(db);
  let st = await rpc(db, "api_state", { p_token: tok });
  assert.ok(st.items.every((i) => i.instructions === null), "Startbauteile haben keine Anleitung");
  const item = st.items.find((i) => i.name === "Abflüsse reinigen");
  st = await rpc(db, "api_save_instructions", { p_token: tok, p_item_id: item.id, p_text: "  \r\n1. Sieb herausnehmen\r\n2. Mit heißem Wasser spülen\n\n   Kein Rohrreiniger!  \n " });
  assert.equal(st.items.find((i) => i.id === item.id).instructions, "1. Sieb herausnehmen\n2. Mit heißem Wasser spülen\n\n   Kein Rohrreiniger!");
  assert.equal(st.items.filter((i) => i.instructions !== null).length, 1, "nur dieses Bauteil ist betroffen");
  // Bearbeiten des Bauteils lässt die Anleitung stehen
  st = await rpc(db, "api_save_item", { p_token: tok, p_id: item.id, p_name: "Abflüsse reinigen", p_room_id: item.room_id, p_turnus_n: 2, p_turnus_unit: "weeks" });
  assert.match(st.items.find((i) => i.id === item.id).instructions, /^1\. Sieb/);
  // Andere Personen sehen und ändern dieselbe Anleitung
  const chris = await rpc(db, "api_invite", { p_token: tok, p_name: "Christina" });
  st = await rpc(db, "api_save_instructions", { p_token: chris.token, p_item_id: item.id, p_text: "Nur heißes Wasser." });
  assert.equal((await rpc(db, "api_state", { p_token: tok })).items.find((i) => i.id === item.id).instructions, "Nur heißes Wasser.");
  // Länge: 4000 Zeichen gehen, 4001 nicht (und ändern nichts)
  st = await rpc(db, "api_save_instructions", { p_token: tok, p_item_id: item.id, p_text: "ä".repeat(4000) });
  assert.equal(st.items.find((i) => i.id === item.id).instructions.length, 4000);
  await assert.rejects(rpc(db, "api_save_instructions", { p_token: tok, p_item_id: item.id, p_text: "x".repeat(4001) }), (e) => e.status === 400 && /zu lang/.test(e.message));
  // Leer entfernt die Anleitung
  for (const leer of ["", "   \n\t ", null]) {
    await rpc(db, "api_save_instructions", { p_token: tok, p_item_id: item.id, p_text: "x" });
    st = await rpc(db, "api_save_instructions", { p_token: tok, p_item_id: item.id, p_text: leer });
    assert.equal(st.items.find((i) => i.id === item.id).instructions, null);
  }
  await assert.rejects(rpc(db, "api_save_instructions", { p_token: tok, p_item_id: 999999, p_text: "x" }), (e) => e.status === 404);
  await assert.rejects(rpc(db, "api_save_instructions", { p_token: "x", p_item_id: item.id, p_text: "x" }), (e) => e.status === 401);
  const priv = await db.query("select has_function_privilege('anon', 'public.api_save_instructions(text,bigint,text)', 'execute') as ok");
  assert.equal(priv.rows[0].ok, true);
});

test("Update von Stand 1: vorhandene Duplikate werden zusammengeführt, alles andere bleibt unverändert", async () => {
  const db = await emptyDb();
  await db.exec(readFileSync(SCHEMA_STAND1, "utf8"));
  const tok = await kaiToken(db);
  let st = await rpc(db, "api_state", { p_token: tok });
  assert.equal(st.schema, undefined, "Stand 1 kennt noch keine Standnummer");
  const kueche = st.rooms.find((r) => r.name === "Küche");
  const bad = st.rooms.find((r) => r.name === "Badezimmer");
  const chris = await rpc(db, "api_invite", { p_token: tok, p_name: "Christina" });

  // So ist der Fehler entstanden: dasselbe Anlegen kommt mehrfach an, Stand 1 nimmt jedes an
  for (let i = 0; i < 4; i++) st = await rpc(db, "api_save_item", { p_token: tok, p_id: null, p_name: i === 3 ? "spülmaschine  reinigen" : "Spülmaschine reinigen", p_room_id: kueche.id, ...(i === 2 ? { p_turnus_n: 4, p_turnus_unit: "weeks" } : {}) });
  const kopien = st.items.filter((i) => i.name.toLowerCase() === "spülmaschine reinigen");
  assert.equal(kopien.length, 4);
  for (let i = 0; i < 2; i++) st = await rpc(db, "api_save_item", { p_token: tok, p_id: null, p_name: "Backofen", p_room_id: kueche.id, p_turnus_n: 3, p_turnus_unit: "months" });
  const backofen = st.items.filter((i) => i.name === "Backofen");
  // Erledigungen und eine Verschiebung hängen an verschiedenen Kopien
  await rpc(db, "api_complete", { p_token: tok, p_item_id: kopien[1].id, p_done_on: "2026-12-01" });
  await rpc(db, "api_complete", { p_token: chris.token, p_item_id: kopien[3].id, p_done_on: "2026-12-04" });
  await rpc(db, "api_complete", { p_token: tok, p_item_id: backofen[1].id, p_done_on: "2026-11-15" });
  const nextMonday = (await db.query("select (public.app_today() + (8 - extract(isodow from public.app_today())::int))::text as d")).rows[0].d;
  await rpc(db, "api_postpone", { p_token: tok, p_item_id: kopien[2].id, p_until: nextMonday });
  // Kein Duplikat: gleicher Name in anderem Raum, und eine archivierte Kopie
  st = await rpc(db, "api_save_item", { p_token: tok, p_id: null, p_name: "Spülmaschine reinigen", p_room_id: bad.id });
  st = await rpc(db, "api_save_item", { p_token: tok, p_id: null, p_name: "Backofen", p_room_id: kueche.id, p_archived: true });
  const before = (await rpc(db, "api_state", { p_token: tok }));

  // Update = neues Schema über die bestehende Datenbank laufen lassen (zweimal: der zweite Lauf ändert nichts mehr)
  await db.exec(readFileSync(SCHEMA, "utf8"));
  const after1 = await rpc(db, "api_state", { p_token: tok });
  await db.exec(readFileSync(SCHEMA, "utf8"));
  st = await rpc(db, "api_state", { p_token: tok });
  assert.deepEqual(st, after1, "zweiter Lauf ändert nichts");
  assert.equal(st.schema, 2);

  // Je Gruppe bleibt der älteste Eintrag
  const sp = st.items.filter((i) => i.name.toLowerCase() === "spülmaschine reinigen" && i.room_id === kueche.id);
  assert.deepEqual(sp.map((i) => i.id), [kopien[0].id]);
  assert.deepEqual(sp[0].turnus, { n: 4, unit: "weeks" }, "fehlender Turnus kommt von einer Kopie");
  assert.equal(sp[0].postponed_until, nextMonday, "Verschiebung einer Kopie bleibt erhalten");
  assert.equal(sp[0].postpone_count, 1);
  assert.equal(sp[0].instructions, null);
  assert.deepEqual(st.completions.filter((c) => c.item_id === sp[0].id).map((c) => [c.done_on, c.person_id]), [["2026-12-01", st.me.id], ["2026-12-04", chris.id]], "Erledigungen der Kopien hängen jetzt am verbliebenen Bauteil");
  const bo = st.items.filter((i) => i.name === "Backofen");
  assert.deepEqual(bo.map((i) => [i.id, i.archived]), [[backofen[0].id, false], [before.items.at(-1).id, true]], "archivierte Kopie bleibt im Archiv");
  assert.deepEqual(st.completions.filter((c) => c.item_id === backofen[0].id).map((c) => c.done_on), ["2026-11-15"]);
  assert.equal(st.items.filter((i) => i.room_id === bad.id && i.name === "Spülmaschine reinigen").length, 1, "gleicher Name im anderen Raum bleibt");

  // Nichts sonst hat sich geändert
  assert.equal(st.completions.length, before.completions.length, "keine Erledigung geht verloren");
  assert.equal(st.items.length, before.items.length - 4, "genau die 3 + 1 überzähligen Kopien sind weg");
  const gone = new Set([kopien[1].id, kopien[2].id, kopien[3].id, backofen[1].id]);
  const strip = (i) => { const { instructions, ...rest } = i; return rest; };
  assert.deepEqual(st.items.filter((i) => i.id !== sp[0].id).map(strip), before.items.filter((i) => !gone.has(i.id) && i.id !== sp[0].id), "alle übrigen Bauteile sind unverändert");
  for (const k of ["persons", "rooms", "absences", "settings", "frozen", "me"]) assert.deepEqual(st[k], before[k], k);
  assert.equal((await rpc(db, "api_state", { p_token: chris.token })).me.name, "Christina", "persönliche Links gelten weiter");

  // Nach dem Update sind keine neuen Duplikate mehr möglich, und die neuen Funktionen sind da
  await assert.rejects(rpc(db, "api_save_item", { p_token: tok, p_id: null, p_name: "Spülmaschine reinigen", p_room_id: kueche.id }), (e) => e.status === 409);
  st = await rpc(db, "api_save_instructions", { p_token: tok, p_item_id: sp[0].id, p_text: "Sieb reinigen, Maschinenreiniger, 65 °C leer laufen lassen." });
  assert.match(st.items.find((i) => i.id === sp[0].id).instructions, /^Sieb reinigen/);
  const fns = await db.query("select proname, count(*)::int as n from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' group by 1 having count(*) > 1");
  assert.deepEqual(fns.rows, [], "keine doppelt definierten Funktionen (sonst wären Aufrufe mehrdeutig)");
});

test("Update-Skripte führen von Stand 1 zum selben Ergebnis wie das erneute Ausführen des vollen Schemas", async (t) => {
  assert.ok(UPDATES.length >= 1, "supabase/*-update-standN.sql fehlt");
  // Ausgangslage: Stand 1 mit Daten und Duplikaten
  const base = await emptyDb();
  await base.exec(readFileSync(SCHEMA_STAND1, "utf8"));
  const tok = await kaiToken(base);
  let st = await rpc(base, "api_state", { p_token: tok });
  const kueche = st.rooms.find((r) => r.name === "Küche");
  const chris = await rpc(base, "api_invite", { p_token: tok, p_name: "Christina" });
  for (let i = 0; i < 5; i++) st = await rpc(base, "api_save_item", { p_token: tok, p_id: null, p_name: "Spülmaschine reinigen", p_room_id: kueche.id, ...(i === 1 ? { p_turnus_n: 4, p_turnus_unit: "weeks" } : {}) });
  const kopien = st.items.filter((i) => i.name === "Spülmaschine reinigen");
  await rpc(base, "api_complete", { p_token: tok, p_item_id: kopien[4].id, p_done_on: "2026-12-02" });
  await rpc(base, "api_complete", { p_token: chris.token, p_item_id: kopien[2].id, p_done_on: "2026-12-04" });
  await rpc(base, "api_save_absence", { p_token: tok, p_id: null, p_person_id: chris.id, p_from: "2026-12-21", p_to: "2026-12-27" });

  // Zwei identische Kopien: eine bekommt das volle Schema, die andere nur die Update-Skripte
  const viaSchema = await cloneDb(base);
  const viaUpdate = await cloneDb(base);
  // Kopierte Datenbanken halten den Prozess offen, deshalb am Ende ausdrücklich schließen
  t.after(() => Promise.all([base, viaSchema, viaUpdate].map((db) => db.close())));
  await viaSchema.exec(readFileSync(SCHEMA, "utf8"));
  for (const f of UPDATES) await viaUpdate.exec(readFileSync(f, "utf8"));

  const q = (db, sql) => db.query(sql).then((r) => r.rows);
  const snapshot = async (db) => ({
    functions: await q(db, "select p.proname, pg_get_function_identity_arguments(p.oid) as args, pg_get_functiondef(p.oid) as def, coalesce(p.proacl::text, '') as acl from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' order by 1, 2"),
    columns: await q(db, "select table_name, column_name, data_type, is_nullable, column_default from information_schema.columns where table_schema = 'public' order by table_name, ordinal_position"),
    indexes: await q(db, "select indexname, indexdef from pg_indexes where schemaname = 'public' order by 1"),
    constraints: await q(db, "select conrelid::regclass::text as tbl, pg_get_constraintdef(oid) as def from pg_constraint where connamespace = 'public'::regnamespace order by 1, 2"),
    tables: await q(db, "select relname, relrowsecurity, coalesce(relacl::text, '') as acl from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' order by 1"),
    items: await q(db, "select * from public.items order by id"),
    completions: await q(db, "select * from public.completions order by id"),
    state: await rpc(db, "api_state", { p_token: tok }),
  });
  const a = await snapshot(viaSchema);
  let b = await snapshot(viaUpdate);
  for (const k of Object.keys(a)) assert.deepEqual(b[k], a[k], `Unterschied bei: ${k}`);
  assert.equal(a.state.schema, 2);
  assert.equal(a.state.items.filter((i) => i.name === "Spülmaschine reinigen").length, 1);
  assert.equal(a.functions.some((f) => f.proname === "api_save_instructions" && /anon=X/.test(f.acl)), true);

  // Die Update-Skripte sind mehrfach ausführbar
  for (const f of UPDATES) await viaUpdate.exec(readFileSync(f, "utf8"));
  b = await snapshot(viaUpdate);
  for (const k of Object.keys(a)) assert.deepEqual(b[k], a[k], `nach zweitem Lauf Unterschied bei: ${k}`);
});
