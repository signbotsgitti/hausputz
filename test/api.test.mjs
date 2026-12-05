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
  assert.equal(st.schema, 3);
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
  assert.equal(st.schema, 3);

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
  for (const k of ["persons", "settings", "frozen", "me"]) assert.deepEqual(st[k], before[k], k);
  // Seit Stand 3 tragen Räume und Aufenthalte zusätzlich den Haushalt; der Bestand liegt im Standard-Haushalt
  assert.equal(st.households.length, 1);
  const home = st.households[0];
  assert.deepEqual([home.name, home.is_default], ["München", true]);
  assert.ok(st.rooms.every((r) => r.household_id === home.id));
  assert.deepEqual(st.rooms.map(({ household_id, ...r }) => r), before.rooms, "rooms");
  assert.deepEqual(st.absences.map(({ household_id, ...a }) => a), before.absences, "absences");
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
  await rpc(base, "api_freeze_weeks", { p_token: tok, p_weeks: JSON.stringify([{ week_start: "2026-11-23", person_id: chris.id }, { week_start: "2026-11-16", person_id: null }]) });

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
    households: await q(db, "select id, name, sort, is_default from public.households order by id"),
    rooms: await q(db, "select * from public.rooms order by id"),
    absences: await q(db, "select * from public.absences order by id"),
    weeks: await q(db, "select household_id, week_start::text, person_id from public.week_assignments order by 1, 2"),
    items: await q(db, "select * from public.items order by id"),
    completions: await q(db, "select * from public.completions order by id"),
    state: await rpc(db, "api_state", { p_token: tok }),
  });
  const a = await snapshot(viaSchema);
  let b = await snapshot(viaUpdate);
  for (const k of Object.keys(a)) assert.deepEqual(b[k], a[k], `Unterschied bei: ${k}`);
  assert.equal(a.state.schema, 3);
  assert.deepEqual(a.state.households.map((h) => [h.name, h.is_default]), [["München", true]]);
  assert.equal(a.state.items.filter((i) => i.name === "Spülmaschine reinigen").length, 1);
  assert.equal(a.functions.some((f) => f.proname === "api_save_instructions" && /anon=X/.test(f.acl)), true);
  for (const fn of ["api_save_household", "api_copy_item", "api_save_room", "api_save_absence"]) assert.equal(a.functions.filter((f) => f.proname === fn && /anon=X/.test(f.acl)).length, 1, fn);
  assert.deepEqual(a.weeks.map((w) => [w.week_start, w.person_id]), [["2026-11-16", null], ["2026-11-23", chris.id]], "festgeschriebene Wochen bleiben, jetzt im Standard-Haushalt");
  assert.deepEqual(a.state.frozen, { "2026-11-16": null, "2026-11-23": chris.id });
  assert.deepEqual(a.state.frozen_all, { [a.state.households[0].id]: a.state.frozen });

  // Die Update-Skripte sind mehrfach ausführbar
  for (const f of UPDATES) await viaUpdate.exec(readFileSync(f, "utf8"));
  b = await snapshot(viaUpdate);
  for (const k of Object.keys(a)) assert.deepEqual(b[k], a[k], `nach zweitem Lauf Unterschied bei: ${k}`);
});

test("Update auf Stand 3 setzt Stand 2 voraus: auf Stand 1 bricht es ab und ändert nichts", async (t) => {
  const db = await emptyDb();
  await db.exec(readFileSync(SCHEMA_STAND1, "utf8"));
  const stand3 = UPDATES.find((u) => /stand3\.sql$/.test(u.pathname));
  await assert.rejects(db.exec(readFileSync(stand3, "utf8")), /Erst das Update auf Stand 2/);
  const tables = await db.query("select count(*)::int as n from pg_class where relnamespace = 'public'::regnamespace and relname = 'households'");
  assert.equal(tables.rows[0].n, 0);
  assert.equal((await rpc(db, "api_state", { p_token: await kaiToken(db) })).schema, undefined);
});

test("Haushalte: anlegen, umbenennen, eigene Räume; Namen je Haushalt eindeutig", async () => {
  const db = await freshDb();
  const tok = await kaiToken(db);
  let st = await rpc(db, "api_state", { p_token: tok });
  const home = st.households[0];
  assert.deepEqual(st.households.map((h) => [h.name, h.is_default]), [["München", true]]);
  assert.ok(st.rooms.every((r) => r.household_id === home.id));

  st = await rpc(db, "api_save_household", { p_token: tok, p_id: null, p_name: "  Alcaufar " });
  assert.deepEqual(st.households.map((h) => [h.name, h.is_default]), [["München", true], ["Alcaufar", false]]);
  const alc = st.households[1];
  // Startet leer: nur der Eintrag für das ganze Haus, keine Bauteile
  assert.deepEqual(st.rooms.filter((r) => r.household_id === alc.id).map((r) => [r.name, r.is_whole_home]), [["Ganzes Haus", true]]);
  const alcRooms = () => new Set(st.rooms.filter((r) => r.household_id === alc.id).map((r) => r.id));
  assert.equal(st.items.filter((i) => alcRooms().has(i.room_id)).length, 0);
  // Doppelt anlegen (Mehrfachtipp) und Umbenennen auf einen vorhandenen Namen werden abgelehnt
  for (const name of ["Alcaufar", "ALCAUFAR", "münchen"]) await assert.rejects(rpc(db, "api_save_household", { p_token: tok, p_id: null, p_name: name }), (e) => e.status === 409);
  await assert.rejects(rpc(db, "api_save_household", { p_token: tok, p_id: alc.id, p_name: "München" }), (e) => e.status === 409);
  await assert.rejects(rpc(db, "api_save_household", { p_token: tok, p_id: null, p_name: " " }), (e) => e.status === 400);
  await assert.rejects(rpc(db, "api_save_household", { p_token: tok, p_id: 99999, p_name: "X" }), (e) => e.status === 404);
  st = await rpc(db, "api_state", { p_token: tok });
  assert.equal(st.households.length, 2);
  assert.equal(st.rooms.filter((r) => r.is_whole_home).length, 2);
  st = await rpc(db, "api_save_household", { p_token: tok, p_id: alc.id, p_name: "Menorca" });
  assert.equal(st.households[1].name, "Menorca");

  // Räume: derselbe Name ist in beiden Haushalten möglich, innerhalb eines Haushalts nur einmal
  st = await rpc(db, "api_save_room", { p_token: tok, p_id: null, p_name: "Küche", p_household_id: alc.id });
  const kueche2 = st.rooms.find((r) => r.name === "Küche" && r.household_id === alc.id);
  assert.ok(kueche2);
  await assert.rejects(rpc(db, "api_save_room", { p_token: tok, p_id: null, p_name: "küche", p_household_id: alc.id }), (e) => e.status === 409);
  await assert.rejects(rpc(db, "api_save_room", { p_token: tok, p_id: null, p_name: "Küche", p_household_id: home.id }), (e) => e.status === 409);
  await assert.rejects(rpc(db, "api_save_room", { p_token: tok, p_id: null, p_name: "Terrasse", p_household_id: 99999 }), (e) => e.status === 404);
  await assert.rejects(rpc(db, "api_save_room", { p_token: tok, p_id: 99999, p_name: "Terrasse" }), (e) => e.status === 404);
  st = await rpc(db, "api_save_room", { p_token: tok, p_id: null, p_name: "Terrasse", p_household_id: alc.id });
  // Umbenennen prüft gegen den Haushalt des Raums; ohne Haushalt landet ein neuer Raum im Standard-Haushalt (ältere App)
  st = await rpc(db, "api_save_room", { p_token: tok, p_id: st.rooms.find((r) => r.name === "Terrasse").id, p_name: "Balkon" });
  assert.equal(st.rooms.filter((r) => r.name === "Balkon").length, 2);
  st = await rpc(db, "api_save_room", { p_token: tok, p_id: null, p_name: "Keller" });
  assert.equal(st.rooms.find((r) => r.name === "Keller").household_id, home.id);
  const priv = await db.query("select has_function_privilege('anon', 'public.api_save_household(text,bigint,text)', 'execute') as a, has_table_privilege('anon', 'public.households', 'select') as t, (select relrowsecurity from pg_class where oid = 'public.households'::regclass) as rls");
  assert.deepEqual(priv.rows[0], { a: true, t: false, rls: true });
});

test("Bauteil kopieren: Name, Turnus und Anleitung, ohne Erledigungen; auch in den anderen Haushalt", async () => {
  const db = await freshDb();
  const tok = await kaiToken(db);
  let st = await rpc(db, "api_state", { p_token: tok });
  const room = (name, hid = st.households[0].id) => st.rooms.find((r) => r.name === name && r.household_id === hid);
  const src = st.items.find((i) => i.name === "Vorhänge waschen");
  await rpc(db, "api_save_instructions", { p_token: tok, p_item_id: src.id, p_text: "30 Grad, Feinwäsche.\nFeucht aufhängen." });
  await rpc(db, "api_complete", { p_token: tok, p_item_id: src.id, p_done_on: "2026-11-01" });
  await rpc(db, "api_postpone", { p_token: tok, p_item_id: src.id, p_until: (await db.query("select (public.app_today() + (8 - extract(isodow from public.app_today())::int))::text as d")).rows[0].d });

  // In einen anderen Raum desselben Haushalts
  st = await rpc(db, "api_copy_item", { p_token: tok, p_item_id: src.id, p_room_id: room("Wohnen").id });
  const kopie = st.items.find((i) => i.name === "Vorhänge waschen" && i.room_id === room("Wohnen").id);
  assert.deepEqual([kopie.turnus, kopie.instructions, kopie.archived, kopie.postponed_until, kopie.postpone_count],
    [{ n: 6, unit: "months" }, "30 Grad, Feinwäsche.\nFeucht aufhängen.", false, null, 0]);
  assert.equal(st.completions.filter((c) => c.item_id === kopie.id).length, 0, "die Kopie gilt als noch nie erledigt");
  assert.equal(st.completions.filter((c) => c.item_id === src.id).length, 1, "das Original bleibt unverändert");
  assert.ok(kopie.sort > src.sort);
  // Noch einmal dorthin oder in den eigenen Raum: abgelehnt, es entsteht nichts
  const n = st.items.length;
  await assert.rejects(rpc(db, "api_copy_item", { p_token: tok, p_item_id: src.id, p_room_id: room("Wohnen").id }), (e) => e.status === 409 && /gibt es in dem Raum schon/.test(e.message));
  await assert.rejects(rpc(db, "api_copy_item", { p_token: tok, p_item_id: src.id, p_room_id: src.room_id }), (e) => e.status === 409);
  await assert.rejects(rpc(db, "api_copy_item", { p_token: tok, p_item_id: 99999, p_room_id: room("Wohnen").id }), (e) => e.status === 404 && /Bauteil unbekannt/.test(e.message));
  await assert.rejects(rpc(db, "api_copy_item", { p_token: tok, p_item_id: src.id, p_room_id: 99999 }), (e) => e.status === 404 && /Raum unbekannt/.test(e.message));
  assert.equal((await rpc(db, "api_state", { p_token: tok })).items.length, n);

  // In den anderen Haushalt
  st = await rpc(db, "api_save_household", { p_token: tok, p_id: null, p_name: "Alcaufar" });
  const alc = st.households[1];
  st = await rpc(db, "api_save_room", { p_token: tok, p_id: null, p_name: "Schlafzimmer", p_household_id: alc.id });
  st = await rpc(db, "api_copy_item", { p_token: tok, p_item_id: src.id, p_room_id: room("Schlafzimmer", alc.id).id });
  const drueben = st.items.find((i) => i.room_id === room("Schlafzimmer", alc.id).id);
  assert.deepEqual([drueben.name, drueben.turnus, drueben.instructions], ["Vorhänge waschen", { n: 6, unit: "months" }, "30 Grad, Feinwäsche.\nFeucht aufhängen."]);
  // Übergreifendes Bauteil ohne Anleitung in "Ganzes Haus"
  const fenster = st.items.find((i) => i.name === "Fenster");
  st = await rpc(db, "api_copy_item", { p_token: tok, p_item_id: fenster.id, p_room_id: room("Ganzes Haus", alc.id).id });
  assert.deepEqual(st.items.filter((i) => i.name === "Fenster").map((i) => [i.turnus, i.instructions]), [[{ n: 3, unit: "months" }, null], [{ n: 3, unit: "months" }, null]]);
  // Ein archiviertes Original lässt sich kopieren; die Kopie ist aktiv
  await rpc(db, "api_save_item", { p_token: tok, p_id: fenster.id, p_name: "Fenster", p_room_id: fenster.room_id, p_turnus_n: 3, p_turnus_unit: "months", p_archived: true });
  st = await rpc(db, "api_copy_item", { p_token: tok, p_item_id: fenster.id, p_room_id: room("Küche").id });
  assert.equal(st.items.find((i) => i.name === "Fenster" && i.room_id === room("Küche").id).archived, false);
});

test("Aufenthalt: Eintrag mit Haushalt, für alle auf einmal, ohne Doppelte; festgeschriebene Wochen je Haushalt", async () => {
  const db = await freshDb();
  const tok = await kaiToken(db);
  const chris = await rpc(db, "api_invite", { p_token: tok, p_name: "Christina" });
  const gast = await rpc(db, "api_invite", { p_token: tok, p_name: "Gast" });
  await rpc(db, "api_person_action", { p_token: tok, p_id: gast.id, p_action: "deactivate" });
  let st = await rpc(db, "api_save_household", { p_token: tok, p_id: null, p_name: "Alcaufar" });
  const [home, alc] = st.households;
  const kai = st.me.id;

  // Für alle aktiven Personen auf einmal (ohne p_person_id); die deaktivierte Person bekommt keinen Eintrag
  st = await rpc(db, "api_save_absence", { p_token: tok, p_id: null, p_person_id: null, p_from: "2026-12-21", p_to: "2027-01-03", p_household_id: alc.id });
  assert.deepEqual(st.absences.map((a) => [a.person_id, a.household_id, a.from_date, a.to_date]), [[kai, alc.id, "2026-12-21", "2027-01-03"], [chris.id, alc.id, "2026-12-21", "2027-01-03"]]);
  // Derselbe Eintrag noch einmal (Mehrfachtipp, erneuter Versuch) legt nichts Zweites an
  st = await rpc(db, "api_save_absence", { p_token: tok, p_id: null, p_person_id: null, p_from: "2026-12-21", p_to: "2027-01-03", p_household_id: alc.id });
  st = await rpc(db, "api_save_absence", { p_token: tok, p_id: null, p_person_id: kai, p_from: "2026-12-21", p_to: "2027-01-03", p_household_id: alc.id });
  assert.equal(st.absences.length, 2);
  // Gleicher Zeitraum, aber "unterwegs" ist ein anderer Eintrag
  st = await rpc(db, "api_save_absence", { p_token: tok, p_id: null, p_person_id: chris.id, p_from: "2026-12-21", p_to: "2027-01-03" });
  assert.equal(st.absences.length, 3);
  const unterwegs = st.absences.find((a) => a.household_id === null);
  assert.equal(unterwegs.person_id, chris.id);
  // Ändern: Ort und Zeitraum
  st = await rpc(db, "api_save_absence", { p_token: tok, p_id: unterwegs.id, p_person_id: chris.id, p_from: "2027-02-01", p_to: "2027-02-05", p_household_id: alc.id });
  assert.deepEqual(st.absences.filter((a) => a.id === unterwegs.id).map((a) => [a.household_id, a.from_date]), [[alc.id, "2027-02-01"]]);
  // Prüfungen
  await assert.rejects(rpc(db, "api_save_absence", { p_token: tok, p_id: null, p_person_id: kai, p_from: "2027-03-01", p_to: "2027-03-02", p_household_id: home.id }), (e) => e.status === 400 && /Standard-Haushalt/.test(e.message));
  await assert.rejects(rpc(db, "api_save_absence", { p_token: tok, p_id: null, p_person_id: kai, p_from: "2027-03-01", p_to: "2027-03-02", p_household_id: 99999 }), (e) => e.status === 404);
  await assert.rejects(rpc(db, "api_save_absence", { p_token: tok, p_id: unterwegs.id, p_person_id: null, p_from: "2027-03-01", p_to: "2027-03-02" }), (e) => e.status === 404, "beim Ändern ist die Person Pflicht");
  await assert.rejects(rpc(db, "api_save_absence", { p_token: tok, p_id: null, p_person_id: null, p_from: "2027-03-02", p_to: "2027-03-01" }), (e) => e.status === 400);

  // Festschreiben je Haushalt; ohne household_id gilt der Standard-Haushalt, unbekannte Haushalte werden übergangen
  st = await rpc(db, "api_freeze_weeks", { p_token: tok, p_weeks: JSON.stringify([
    { week_start: "2026-11-23", person_id: kai }, { household_id: home.id, week_start: "2026-11-16", person_id: chris.id },
    { household_id: alc.id, week_start: "2026-11-23", person_id: null }, { household_id: alc.id, week_start: "2026-11-16", person_id: kai },
    { household_id: 99999, week_start: "2026-11-16", person_id: kai }, { household_id: alc.id, week_start: "2999-01-04", person_id: kai }]) });
  assert.deepEqual(st.frozen, { "2026-11-16": chris.id, "2026-11-23": kai });
  assert.deepEqual(st.frozen_all, { [home.id]: { "2026-11-16": chris.id, "2026-11-23": kai }, [alc.id]: { "2026-11-16": kai, "2026-11-23": null } });
  st = await rpc(db, "api_freeze_weeks", { p_token: tok, p_weeks: JSON.stringify([{ household_id: alc.id, week_start: "2026-11-23", person_id: chris.id }]) });
  assert.equal(st.frozen_all[alc.id]["2026-11-23"], null, "Festgeschriebenes bleibt");
  // Neuer Startmontag setzt die Festschreibung in allen Haushalten zurück
  st = await rpc(db, "api_save_settings", { p_token: tok, p_start_monday: "2026-11-23", p_start_person_id: kai });
  assert.deepEqual(st.frozen_all, { [home.id]: { "2026-11-16": chris.id }, [alc.id]: { "2026-11-16": kai } });
});
