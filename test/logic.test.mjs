import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ABSENT_DAYS_PER_WEEK, addTurnus, addMonths, weekOf, weekStart, dueDate, itemStatus, isAbsentInWeek,
  assignments, assigneeForWeek, fairnessHint, thisWeekList, nextWeekList, applyPostpone, applyUnpostpone,
  applyComplete, applyUndo, applyEditCompletion, lastCompletion, weeksToFreeze, turnusLabel, isIsoDate,
  duplicateOf, normName,
} from "../public/lib/logic.js";

const A = "a", B = "b";
const persons = [{ id: A, name: "Kai", sort: 1, active: true }, { id: B, name: "Christina", sort: 2, active: true }];
const settings = { start_monday: "2026-11-30", start_person_id: A };
const ctx = (over = {}) => ({ settings, persons, absences: [], frozen: {}, items: [], completions: [], ...over });
const item = (over = {}) => ({ id: 1, name: "Böden saugen", room_id: "r1", turnus: { n: 1, unit: "weeks" }, archived: false, postponed_until: null, postpone_count: 0, sort: 1, ...over });
const done = (id, item_id, person_id, done_on) => ({ id, item_id, person_id, done_on, created_at: String(id).padStart(6, "0") });

const seq = (c, from, n) => { const out = []; let ws = weekStart(from); const m = assignments(c, (() => { let w = ws; for (let i = 1; i < n; i++) w = weekStart(new Date(Date.UTC(+w.slice(0, 4), +w.slice(5, 7) - 1, +w.slice(8) + 7)).toISOString().slice(0, 10)); return w; })()); for (const [w, who] of m) if (w >= ws) out.push(who); return out; };

test("Datum: Wochenstart und ISO-Prüfung", () => {
  assert.equal(weekStart("2026-12-03"), "2026-11-30");
  assert.deepEqual(weekOf("2026-12-20"), { start: "2026-12-14", end: "2026-12-20" });
  assert.equal(isIsoDate("2026-02-30"), false);
  assert.equal(isIsoDate("2026-02-28"), true);
  assert.equal(turnusLabel({ n: 12, unit: "months" }), "1 Jahr");
  assert.equal(turnusLabel({ n: 5, unit: "days" }), "5 Tage");
  assert.equal(turnusLabel(null), "Turnus fehlt");
});

test("1. Erledigt Sa 12.12.2026, Turnus 1 Woche: fällig Sa 19.12., erscheint in der Woche 14.–20.12.", () => {
  const c = ctx({ items: [item()], completions: [done(1, 1, A, "2026-12-12")] });
  assert.equal(dueDate(item(), c.completions[0], "2026-12-14"), "2026-12-19");
  const st = itemStatus(item(), c.completions, "2026-12-14");
  assert.equal(st.status, "faellig");
  assert.equal(st.openSince, null);
  // In der Woche davor (7.–13.12.) ist es erledigt, nicht fällig
  assert.equal(itemStatus(item(), c.completions, "2026-12-13").status, "erledigt");
  assert.deepEqual(thisWeekList(c, "2026-12-16").rows.map((r) => r.item.id), [1]);
});

test("2. Turnus in Monaten über ein Monatsende hinweg (Kalendermonate)", () => {
  assert.equal(addMonths("2026-01-31", 1), "2026-02-28");
  assert.equal(addMonths("2028-01-31", 1), "2028-02-29"); // Schaltjahr
  assert.equal(addTurnus("2026-08-31", { n: 3, unit: "months" }), "2026-11-30");
  assert.equal(addTurnus("2026-03-15", { n: 12, unit: "months" }), "2027-03-15");
  assert.equal(addTurnus("2026-10-25", { n: 3, unit: "days" }), "2026-10-28"); // Sommerzeitende dazwischen
});

test("3. Fällig am 10.12., nicht erledigt: ab 14.12. weiter fällig mit „offen seit“", () => {
  const it = item({ turnus: { n: 2, unit: "weeks" } });
  const c = ctx({ items: [it], completions: [done(1, 1, A, "2026-11-26")] });
  const st = itemStatus(it, c.completions, "2026-12-16");
  assert.equal(st.due, "2026-12-10");
  assert.equal(st.status, "faellig");
  assert.equal(st.openSince, "2026-12-10");
  const list = thisWeekList(c, "2026-12-16");
  assert.equal(list.rows[0].openSince, "2026-12-10");
  // Liegengebliebenes steht vor dem, was erst diese Woche fällig wird
  const c2 = ctx({ items: [it, item({ id: 2, name: "Spiegel" })], completions: [done(1, 1, A, "2026-11-26"), done(2, 2, B, "2026-12-11")] });
  assert.deepEqual(thisWeekList(c2, "2026-12-16").rows.map((r) => r.item.id), [1, 2]);
});

test("4. Normaler Wechsel: A, B, A, B", () => {
  assert.deepEqual(seq(ctx(), "2026-11-30", 4), [A, B, A, B]);
});

test("5. Wechsel über den Jahreswechsel (KW 53 → KW 1)", () => {
  const c = ctx();
  assert.equal(assigneeForWeek(c, "2026-12-28"), A); // 28.12.2026–03.01.2027, 5. Woche ab Start
  assert.equal(assigneeForWeek(c, "2027-01-04"), B);
  assert.equal(assigneeForWeek(c, "2027-01-11"), A);
  assert.deepEqual(seq(c, "2026-12-21", 4), [B, A, B, A]);
});

test("6. A ist in der eigenen Woche abwesend: B übernimmt, danach ist A dran", () => {
  // Woche 3 (14.–20.12.) wäre A; A fehlt die ganze Woche
  const c = ctx({ absences: [{ person_id: A, from_date: "2026-12-14", to_date: "2026-12-20" }] });
  assert.deepEqual(seq(c, "2026-11-30", 5), [A, B, B, A, B]);
});

test("7. A ist drei Wochen weg: B, B, B, danach A", () => {
  const c = ctx({ absences: [{ person_id: A, from_date: "2026-12-07", to_date: "2026-12-27" }] });
  assert.deepEqual(seq(c, "2026-11-30", 6), [A, B, B, B, A, B]);
});

test("8. Beide weg: keine Zuständigkeit (Plan ruht); danach die Person, die zuletzt nicht dran war", () => {
  const c = ctx({ absences: [
    { person_id: A, from_date: "2026-12-14", to_date: "2026-12-20" },
    { person_id: B, from_date: "2026-12-14", to_date: "2026-12-20" },
  ] });
  // Wochen: A (30.11.), B (7.12.), Plan ruht (14.12.), dann A (B war zuletzt dran), B
  assert.deepEqual(seq(c, "2026-11-30", 5), [A, B, null, A, B]);
  assert.equal(assigneeForWeek(c, "2026-12-16"), null);
});

test("9. Drei Tage Abwesenheit zählen nicht, vier Tage schon", () => {
  assert.equal(ABSENT_DAYS_PER_WEEK, 4);
  const week = weekOf("2026-12-14");
  assert.equal(isAbsentInWeek(A, [{ person_id: A, from_date: "2026-12-15", to_date: "2026-12-17" }], week), false);
  assert.equal(isAbsentInWeek(A, [{ person_id: A, from_date: "2026-12-15", to_date: "2026-12-18" }], week), true);
  // Abwesenheit, die in die Woche hineinragt: nur die Tage innerhalb der Woche zählen
  assert.equal(isAbsentInWeek(A, [{ person_id: A, from_date: "2026-12-10", to_date: "2026-12-16" }], week), false);
  assert.equal(isAbsentInWeek(A, [{ person_id: A, from_date: "2026-12-10", to_date: "2026-12-17" }], week), true);
  // Zwei getrennte Einträge in derselben Woche addieren sich
  assert.equal(isAbsentInWeek(A, [{ person_id: A, from_date: "2026-12-14", to_date: "2026-12-15" }, { person_id: A, from_date: "2026-12-19", to_date: "2026-12-20" }], week), true);
  const c = ctx({ absences: [{ person_id: A, from_date: "2026-12-15", to_date: "2026-12-17" }] });
  assert.equal(assigneeForWeek(c, "2026-12-14"), A); // bleibt dran
});

test("10. Fairness-Hinweis nur, wenn letzte Erledigung = Zuständige und nächste Woche jemand anderes dran ist", () => {
  const last = done(1, 1, A, "2026-12-05");
  assert.equal(fairnessHint(last, A, B), true);
  assert.equal(fairnessHint(last, A, A), false); // nächste Woche dieselbe Person (z. B. B abwesend)
  assert.equal(fairnessHint(last, B, A), false); // andere Person zuständig
  assert.equal(fairnessHint(null, A, B), false); // noch nie erledigt
  assert.equal(fairnessHint(last, A, null), false); // nächste Woche ruht der Plan
  // Im Kontext: Woche ab 14.12. ist A dran, nächste B; A hat zuletzt erledigt
  const c = ctx({ items: [item()], completions: [done(1, 1, A, "2026-12-12")] });
  assert.equal(thisWeekList(c, "2026-12-16").rows[0].hint, true);
  const c2 = ctx({ items: [item()], completions: [done(1, 1, A, "2026-12-12")], absences: [{ person_id: B, from_date: "2026-12-21", to_date: "2026-12-27" }] });
  assert.equal(thisWeekList(c2, "2026-12-16").rows[0].hint, false);
});

test("11. Verschieben: raus aus dieser Woche, rein in die nächste; Erledigen hebt die Verschiebung auf", () => {
  const today = "2026-12-16";
  let it = item();
  let c = ctx({ items: [it], completions: [done(1, 1, A, "2026-12-12")] });
  assert.equal(thisWeekList(c, today).rows.length, 1);
  assert.equal(nextWeekList(c, today).rows.length, 0);

  it = applyPostpone(it, today);
  assert.equal(it.postponed_until, "2026-12-21");
  assert.equal(it.postpone_count, 1);
  c = { ...c, items: [it] };
  assert.equal(thisWeekList(c, today).rows.length, 0);
  const next = nextWeekList(c, today);
  assert.equal(next.rows.length, 1);
  assert.equal(next.rows[0].postponed, true);
  assert.equal(next.assignee, B);

  // Rückgängig
  c = { ...c, items: [applyUnpostpone(it)] };
  assert.equal(thisWeekList(c, today).rows.length, 1);

  // Erledigen hebt die Verschiebung auf
  const r = applyComplete(it, c.completions, { person_id: A, done_on: today });
  assert.equal(r.item.postponed_until, null);
  c = { ...c, items: [r.item], completions: r.completions };
  assert.equal(thisWeekList(c, today).rows.length, 0);
  assert.equal(itemStatus(r.item, c.completions, today).due, "2026-12-23");
  // In der Folgewoche greift die (alte) Verschiebung nicht mehr
  const stale = item({ postponed_until: "2026-12-21" });
  assert.equal(thisWeekList(ctx({ items: [stale], completions: [done(1, 1, A, "2026-12-12")] }), "2026-12-22").rows.length, 1);
});

test("12. Nachträglich geändertes Datum verschiebt die Fälligkeit; Rückgängig stellt den vorherigen Stand her", () => {
  const today = "2026-12-16";
  const it = item({ turnus: { n: 2, unit: "weeks" } });
  let completions = [done(1, 1, A, "2026-11-20"), done(2, 1, B, "2026-12-05")];
  assert.equal(itemStatus(it, completions, today).due, "2026-12-19");
  completions = applyEditCompletion(completions, 2, { done_on: "2026-12-10", person_id: A }, today);
  assert.equal(itemStatus(it, completions, today).due, "2026-12-24");
  assert.equal(lastCompletion(completions, 1).person_id, A);
  assert.throws(() => applyEditCompletion(completions, 2, { done_on: "2026-12-17" }, today), /Zukunft/);
  completions = applyUndo(it, completions);
  assert.equal(itemStatus(it, completions, today).due, "2026-12-04");
  assert.equal(lastCompletion(completions, 1).id, 1);
  completions = applyUndo(it, completions);
  assert.equal(lastCompletion(completions, 1), null);
  assert.equal(itemStatus(it, completions, today).due, today); // nie erledigt = sofort fällig
});

test("13. Bauteil ohne Turnus erscheint in keiner Wochenliste", () => {
  const it = item({ turnus: null });
  const c = ctx({ items: [it, item({ id: 2, turnus: { n: 0, unit: "days" } })] });
  assert.equal(itemStatus(it, [], "2026-12-16").status, "kein_turnus");
  assert.equal(thisWeekList(c, "2026-12-16").rows.length, 0);
  assert.equal(nextWeekList(c, "2026-12-16").rows.length, 0);
});

test("Kurzer Turnus (3 Tage) wird in derselben Woche erneut fällig; nie erledigt = sofort fällig", () => {
  const it = item({ name: "Müll runterbringen", turnus: { n: 3, unit: "days" } });
  const c = ctx({ items: [it], completions: [done(1, 1, A, "2026-12-14")] });
  assert.equal(itemStatus(it, c.completions, "2026-12-17").due, "2026-12-17");
  assert.equal(thisWeekList(c, "2026-12-17").rows.length, 1);
  assert.equal(thisWeekList(ctx({ items: [item()] }), "2026-12-16").rows[0].due, "2026-12-16");
});

test("Archivierte Bauteile und Nächste-Woche-Logik", () => {
  const c = ctx({ items: [item({ archived: true })], completions: [] });
  assert.equal(thisWeekList(c, "2026-12-16").rows.length, 0);
  // fällig am Mi 23.12. → nächste Woche
  const c2 = ctx({ items: [item()], completions: [done(1, 1, B, "2026-12-16")] });
  assert.equal(thisWeekList(c2, "2026-12-17").rows.length, 0);
  assert.deepEqual(nextWeekList(c2, "2026-12-17").rows.map((r) => r.due), ["2026-12-23"]);
});

test("Festgeschriebene Wochen werden nicht neu berechnet; nachträgliche Abwesenheit ändert nur laufende/künftige Wochen", () => {
  // Woche 2 (7.12.) wurde als B festgeschrieben. Nachträglich wird B für diese Woche als abwesend eingetragen.
  const c = ctx({ frozen: { "2026-11-30": A, "2026-12-07": B }, absences: [{ person_id: B, from_date: "2026-12-07", to_date: "2026-12-13" }] });
  assert.deepEqual(seq(c, "2026-11-30", 4), [A, B, A, B]);
  // Ohne Festschreibung hätte A übernommen und wäre danach B dran gewesen
  const c2 = ctx({ absences: [{ person_id: B, from_date: "2026-12-07", to_date: "2026-12-13" }] });
  assert.deepEqual(seq(c2, "2026-11-30", 4), [A, A, B, A]);
  // Zu fixierende Wochen am 16.12.: die beiden abgeschlossenen Wochen
  assert.deepEqual(weeksToFreeze(ctx(), "2026-12-16"), [{ week_start: "2026-11-30", person_id: A }, { week_start: "2026-12-07", person_id: B }]);
  assert.deepEqual(weeksToFreeze(c, "2026-12-16"), []);
  // Vor dem Startmontag: keine Zuständigkeit
  assert.equal(assigneeForWeek(ctx(), "2026-11-23"), null);
});

test("Deaktivierte Person wird nicht eingeplant", () => {
  const c = ctx({ persons: [persons[0], { ...persons[1], active: false }] });
  assert.deepEqual(seq(c, "2026-11-30", 3), [A, A, A]);
});

test("Doppelte Bauteile: gleicher Name im selben Raum wird erkannt, archivierte und andere Räume zählen nicht", () => {
  assert.equal(normName("  Spülmaschine   REINIGEN "), "spülmaschine reinigen");
  const items = [
    item({ id: 1, name: "Spülmaschine reinigen", room_id: "kueche" }),
    item({ id: 2, name: "Vorhänge waschen", room_id: "schlafen" }),
    item({ id: 3, name: "Backofen", room_id: "kueche", archived: true }),
  ];
  assert.equal(duplicateOf(items, { room_id: "kueche", name: "spülmaschine  reinigen " })?.id, 1);
  assert.equal(duplicateOf(items, { id: 1, room_id: "kueche", name: "Spülmaschine reinigen" }), null, "das Bauteil selbst ist kein Duplikat");
  assert.equal(duplicateOf(items, { room_id: "wohnen", name: "Vorhänge waschen" }), null, "anderer Raum ist erlaubt");
  assert.equal(duplicateOf(items, { room_id: "kueche", name: "Backofen" }), null, "archivierte zählen nicht");
  assert.equal(duplicateOf(items, { id: 2, room_id: "kueche", name: "Spülmaschine reinigen" })?.id, 1, "Umbenennen/Verschieben auf einen vorhandenen Namen");
});
