// Rechenlogik des Putzplans: reine Funktionen ohne DOM und ohne Netz.
// Alle Datumsangaben sind Strings "YYYY-MM-DD" (reines Datum, keine Zeitstempel).
// Gerechnet wird in UTC, damit Zeitzone und Sommerzeit keine Tage verschieben.

/** Eine Person gilt in einer Woche als abwesend, wenn sie an mindestens so vielen der 7 Tage fehlt. */
export const ABSENT_DAYS_PER_WEEK = 4;

export const UNITS = { days: "Tage", weeks: "Wochen", months: "Monate" };

/** Schnellauswahl für den Turnus (Anzeige -> Wert). */
export const TURNUS_PRESETS = [
  { label: "3 Tage", n: 3, unit: "days" },
  { label: "1 Woche", n: 1, unit: "weeks" },
  { label: "2 Wochen", n: 2, unit: "weeks" },
  { label: "4 Wochen", n: 4, unit: "weeks" },
  { label: "3 Monate", n: 3, unit: "months" },
  { label: "6 Monate", n: 6, unit: "months" },
  { label: "1 Jahr", n: 12, unit: "months" },
];

// ---------------------------------------------------------------------------
// Datum
// ---------------------------------------------------------------------------

const ISO = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isIsoDate(s) {
  if (typeof s !== "string" || !ISO.test(s)) return false;
  const d = toDate(s);
  return fmt(d) === s;
}

function toDate(s) {
  const m = ISO.exec(s);
  if (!m) throw new Error(`Kein Datum: ${s}`);
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
}

function fmt(d) {
  return d.toISOString().slice(0, 10);
}

export function addDays(s, n) {
  const d = toDate(s);
  d.setUTCDate(d.getUTCDate() + n);
  return fmt(d);
}

/** Kalendermonate: 31.01. + 1 Monat = letzter Februartag. */
export function addMonths(s, n) {
  const d = toDate(s);
  const day = d.getUTCDate();
  const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(day, lastDay));
  return fmt(target);
}

/** Datum plus Turnus { n, unit }. */
export function addTurnus(s, turnus) {
  if (!hasTurnus(turnus)) throw new Error("Turnus fehlt");
  const n = Number(turnus.n);
  switch (turnus.unit) {
    case "days": return addDays(s, n);
    case "weeks": return addDays(s, n * 7);
    case "months": return addMonths(s, n);
    default: throw new Error(`Unbekannte Einheit: ${turnus.unit}`);
  }
}

/** Tage von a bis b (b - a). */
export function diffDays(a, b) {
  return Math.round((toDate(b) - toDate(a)) / 86400000);
}

/** Montag der Woche, in der s liegt. */
export function weekStart(s) {
  const d = toDate(s);
  const dow = (d.getUTCDay() + 6) % 7; // Mo = 0 … So = 6
  return addDays(s, -dow);
}

/** Woche (Mo–So) als { start, end }. */
export function weekOf(s) {
  const start = weekStart(s);
  return { start, end: addDays(start, 6) };
}

export function nextWeekOf(s) {
  return weekOf(addDays(weekStart(s), 7));
}

export function hasTurnus(t) {
  return !!t && Number.isInteger(Number(t.n)) && Number(t.n) > 0 && Object.hasOwn(UNITS, t.unit);
}

export function turnusLabel(t) {
  if (!hasTurnus(t)) return "Turnus fehlt";
  const preset = TURNUS_PRESETS.find((p) => p.n === Number(t.n) && p.unit === t.unit);
  if (preset) return preset.label;
  const n = Number(t.n);
  const unit = { days: n === 1 ? "Tag" : "Tage", weeks: n === 1 ? "Woche" : "Wochen", months: n === 1 ? "Monat" : "Monate" }[t.unit];
  return `${n} ${unit}`;
}

/** Deutsche Kurzanzeige "Sa 12.12." bzw. mit Jahr. */
const WD = ["So", "Mo", "Di", "Mi", "Do", "Fr", "Sa"];
export function fmtDe(s, { year = false, weekday = true } = {}) {
  if (!s) return "";
  const d = toDate(s);
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const base = year ? `${dd}.${mm}.${d.getUTCFullYear()}` : `${dd}.${mm}.`;
  return weekday ? `${WD[d.getUTCDay()]} ${base}` : base;
}

export function fmtWeek(week) {
  return `${fmtDe(week.start, { weekday: false })} – ${fmtDe(week.end, { weekday: false, year: true })}`;
}

// ---------------------------------------------------------------------------
// Erledigungen und Fälligkeit
// ---------------------------------------------------------------------------

/** Letzte Erledigung eines Bauteils (höchstes Datum, bei Gleichstand die zuletzt eingetragene). */
export function lastCompletion(completions, itemId) {
  let best = null;
  for (const c of completions) {
    if (c.item_id !== itemId) continue;
    if (!best || c.done_on > best.done_on || (c.done_on === best.done_on && seq(c) > seq(best))) best = c;
  }
  return best;
}
const seq = (c) => (c.created_at ?? "") + String(c.id ?? "");

/**
 * Fälligkeit eines Bauteils. null = kein Turnus (nicht eingeplant).
 * Ohne bisherige Erledigung: sofort fällig (= heute).
 */
export function dueDate(item, last, today) {
  if (!hasTurnus(item.turnus)) return null;
  if (!last) return today;
  return addTurnus(last.done_on, item.turnus);
}

/**
 * Status eines Bauteils in einer Woche. Es gibt nur "faellig" und "erledigt" (plus "kein_turnus").
 * Fällig = Fälligkeit spätestens am Sonntag der Woche. openSince = Fälligkeit, wenn sie vor der Woche liegt.
 */
export function itemStatus(item, completions, today, week = weekOf(today)) {
  const last = lastCompletion(completions, item.id);
  const due = dueDate(item, last, today);
  if (due === null) return { due: null, status: "kein_turnus", openSince: null, last };
  const status = due <= week.end ? "faellig" : "erledigt";
  const openSince = status === "faellig" && due < week.start ? due : null;
  return { due, status, openSince, last };
}

/** Verschiebung aktiv = "verschoben bis" liegt nach dem Sonntag der Woche. */
export function isPostponed(item, week) {
  return !!item.postponed_until && item.postponed_until > week.end;
}

// ---------------------------------------------------------------------------
// Abwesenheit (alle Einträge einer Person, gleich wohin: Tage, an denen sie nicht zu Hause ist)
// ---------------------------------------------------------------------------

/** Zahl der Tage einer Woche, an denen die Person laut Einträgen nicht zu Hause ist. */
export function absentDaysInWeek(personId, absences, week) {
  const days = new Set();
  for (const a of absences) {
    if (a.person_id !== personId) continue;
    const from = a.from_date > week.start ? a.from_date : week.start;
    const to = a.to_date < week.end ? a.to_date : week.end;
    for (let d = from; d <= to; d = addDays(d, 1)) days.add(d);
  }
  return days.size;
}

export function isAbsentInWeek(personId, absences, week) {
  return absentDaysInWeek(personId, absences, week) >= ABSENT_DAYS_PER_WEEK;
}

// ---------------------------------------------------------------------------
// Haushalte und Aufenthalt
// ---------------------------------------------------------------------------

/** Schlüssel des einen (stillen) Haushalts, wenn der Kontext keine Haushalte kennt. */
export const SOLO = "solo";

/** Eine Woche zählt für den Ort, an dem die Person an mindestens so vielen der 7 Tage ist. */
export const PRESENT_DAYS_PER_WEEK = 7 - ABSENT_DAYS_PER_WEEK + 1;

const householdsOf = (ctx) => (ctx.households?.length ? ctx.households : [{ id: SOLO, is_default: true }]);
const frozenOf = (ctx, hid) => (ctx.households?.length ? ctx.frozen?.[hid] : ctx.frozen) ?? {};

/** Standard-Haushalt (Zuhause): Dort ist eine Person an jedem Tag, für den nichts anderes eingetragen ist. */
export function homeOf(ctx) {
  const hs = householdsOf(ctx);
  return (hs.find((h) => h.is_default) ?? hs[0]).id;
}

const newer = (a, b) => (typeof a.id === "number" && typeof b.id === "number" ? a.id > b.id : String(a.id ?? "") > String(b.id ?? ""));

/**
 * Ort einer Person an einem Tag: Haushalts-ID, oder null = unterwegs (nirgends zuständig).
 * Ein Eintrag mit household_id heißt "ist dort", einer ohne heißt "unterwegs"; ohne Eintrag ist die Person zu Hause.
 * Überlappen sich Einträge, gilt der mit dem späteren Beginn (bei gleichem Beginn der zuletzt angelegte).
 */
export function placeOnDay(ctx, personId, day) {
  let best = null;
  for (const a of ctx.absences ?? []) {
    if (a.person_id !== personId || a.from_date > day || a.to_date < day) continue;
    if (!best || a.from_date > best.from_date || (a.from_date === best.from_date && newer(a, best))) best = a;
  }
  return best ? best.household_id ?? null : homeOf(ctx);
}

/** Haushalt, dem die Person in der Woche zugerechnet wird (dort an mindestens 4 der 7 Tage), sonst null. */
export function locationInWeek(ctx, personId, week) {
  const days = new Map();
  for (let d = week.start; d <= week.end; d = addDays(d, 1)) {
    const place = placeOnDay(ctx, personId, d);
    if (place !== null) days.set(place, (days.get(place) ?? 0) + 1);
  }
  for (const [place, n] of days) if (n >= PRESENT_DAYS_PER_WEEK) return place;
  return null;
}

const activeSorted = (ctx) => ctx.persons.filter((p) => p.active !== false)
  .sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0) || String(a.id).localeCompare(String(b.id)));

/** Aktive Personen, die in der Woche dem Haushalt zugerechnet werden (IDs in Personenreihenfolge). */
export function presentIn(ctx, householdId, week) {
  return activeSorted(ctx).filter((p) => locationInWeek(ctx, p.id, week) === householdId).map((p) => p.id);
}

// ---------------------------------------------------------------------------
// Wochenzuständigkeit
// ---------------------------------------------------------------------------

/**
 * Zuständigkeiten aller Haushalte vom Startmontag bis einschließlich der Woche `untilWeekStart`.
 * ctx = { settings: { start_monday, start_person_id }, persons: [{ id, active, sort }],
 *         absences: [{ person_id, from_date, to_date, household_id? }],
 *         households?: [{ id, is_default }], frozen }
 * frozen: mit households { [household_id]: { [week_start]: person_id | null } }, ohne { [week_start]: person_id | null }.
 * Rückgabe: Map week_start -> Map household_id -> person_id | null (null = "Plan ruht").
 *
 * Regeln:
 * - Der Ort entscheidet: Wer in einer Woche allein in einem Haushalt ist, ist dort zuständig.
 * - Sind mehrere im selben Haushalt, wechselt die Zuständigkeit wöchentlich: Dran ist die anwesende Person,
 *   deren letzte Zuständigkeit am längsten zurückliegt (zu Beginn die Startperson).
 * - Es gibt einen einzigen Wechsel über alle Haushalte: Er läuft weiter, egal in welchem Haushalt man gerade ist.
 * - Wochen, in denen in verschiedenen Haushalten verschiedene Personen zuständig sind (jede für sich), zählen
 *   für den Wechsel nicht mit: Danach geht es dort weiter, wo der Wechsel stand.
 * - Ist niemand in einem Haushalt, ruht dessen Plan.
 * - Festgeschriebene Wochen (frozen) werden übernommen und nicht neu berechnet.
 */
export function dutyPlan(ctx, untilWeekStart) {
  const out = new Map();
  const { settings } = ctx;
  if (!settings?.start_monday) return out;
  const persons = activeSorted(ctx);
  const households = householdsOf(ctx);
  const lastDuty = new Map(); // person_id -> Wochenindex der letzten allein getragenen Zuständigkeit
  let idx = 0;
  for (let ws = weekStart(settings.start_monday); ws <= untilWeekStart; ws = addDays(ws, 7), idx++) {
    const week = { start: ws, end: addDays(ws, 6) };
    let where = null; // Ort je Person, nur bei Bedarf berechnet
    const perHousehold = new Map();
    for (const h of households) {
      const frozen = frozenOf(ctx, h.id);
      let who;
      if (Object.hasOwn(frozen, ws)) who = frozen[ws] ?? null;
      else {
        where ??= new Map(persons.map((p) => [p.id, locationInWeek(ctx, p.id, week)]));
        const present = persons.filter((p) => where.get(p.id) === h.id);
        who = present.length === 0 ? null : present.length === 1 ? present[0].id : pickNext(present, lastDuty, settings.start_person_id);
      }
      perHousehold.set(h.id, who);
    }
    const onDuty = new Set([...perHousehold.values()].filter((v) => v !== null && v !== undefined));
    if (onDuty.size === 1) lastDuty.set([...onDuty][0], idx);
    out.set(ws, perHousehold);
  }
  return out;
}

/** Unter mehreren Anwesenden: wessen letzte Zuständigkeit am längsten zurückliegt; war noch niemand dran, die Startperson. */
function pickNext(present, lastDuty, startPersonId) {
  let best = [], bestIdx = Infinity;
  for (const p of present) {
    const li = lastDuty.has(p.id) ? lastDuty.get(p.id) : -1;
    if (li < bestIdx) { best = [p]; bestIdx = li; } else if (li === bestIdx) best.push(p);
  }
  if (best.length > 1 && bestIdx === -1) return (best.find((p) => p.id === startPersonId) ?? best[0]).id;
  return best[0].id;
}

/**
 * Zuständigkeiten eines Haushalts (ctx.household_id, sonst der Standard-Haushalt):
 * Map week_start -> person_id | null. Regeln siehe dutyPlan.
 */
export function assignments(ctx, untilWeekStart) {
  const hid = ctx.household_id ?? homeOf(ctx);
  const out = new Map();
  for (const [ws, perHousehold] of dutyPlan(ctx, untilWeekStart)) out.set(ws, perHousehold.get(hid) ?? null);
  return out;
}

/** Zuständige Person einer Woche (person_id) oder null ("Plan ruht" oder vor dem Startmontag). */
export function assigneeForWeek(ctx, weekStartStr) {
  const ws = weekStart(weekStartStr);
  return assignments(ctx, ws).get(ws) ?? null;
}

/**
 * Abgeschlossene Wochen (vor der laufenden), die noch nicht festgeschrieben sind, für alle Haushalte.
 * Mit ctx.households trägt jeder Eintrag die household_id.
 */
export function weeksToFreeze(ctx, today) {
  const current = weekStart(today);
  const multi = !!ctx.households?.length;
  const res = [];
  for (const [ws, perHousehold] of dutyPlan(ctx, addDays(current, -7))) {
    if (ws >= current) continue;
    for (const [hid, who] of perHousehold) {
      if (Object.hasOwn(frozenOf(ctx, hid), ws)) continue;
      res.push(multi ? { household_id: hid, week_start: ws, person_id: who } : { week_start: ws, person_id: who });
    }
  }
  return res;
}

// ---------------------------------------------------------------------------
// Wochenlisten, Fairness, Verschieben
// ---------------------------------------------------------------------------

/**
 * Fairness-Hinweis: Die diese Woche zuständige Person hat das Bauteil auch beim letzten Mal erledigt,
 * und nächste Woche ist eine andere Person dran.
 */
export function fairnessHint(last, thisAssignee, nextAssignee) {
  return !!last && !!thisAssignee && last.person_id === thisAssignee && !!nextAssignee && nextAssignee !== thisAssignee;
}

function activeWithTurnus(items) {
  return items.filter((i) => !i.archived);
}

/**
 * Liste "Diese Woche": fällige Bauteile, die nicht auf nächste Woche geschoben sind.
 * Reihenfolge: Liegengebliebenes zuerst (älteste Fälligkeit oben), dann nach Fälligkeit, dann Sortierung.
 */
export function thisWeekList(ctx, today) {
  const week = weekOf(today);
  const thisA = assigneeForWeek(ctx, week.start);
  const nextA = assigneeForWeek(ctx, addDays(week.start, 7));
  const rows = [];
  for (const item of activeWithTurnus(ctx.items)) {
    const st = itemStatus(item, ctx.completions, today, week);
    if (st.status !== "faellig") continue;
    if (isPostponed(item, week)) continue;
    rows.push({ item, ...st, hint: fairnessHint(st.last, thisA, nextA), postponeCount: item.postpone_count ?? 0 });
  }
  rows.sort((a, b) => (b.openSince ? 1 : 0) - (a.openSince ? 1 : 0) || a.due.localeCompare(b.due) || (a.item.sort ?? 0) - (b.item.sort ?? 0) || a.item.name.localeCompare(b.item.name, "de"));
  return { week, assignee: thisA, nextAssignee: nextA, rows };
}

/** Liste "Kommende Woche": Fälligkeit in der nächsten Woche plus die verschobenen Bauteile. */
export function nextWeekList(ctx, today) {
  const week = weekOf(today);
  const next = nextWeekOf(today);
  const assignee = assigneeForWeek(ctx, next.start);
  const rows = [];
  for (const item of activeWithTurnus(ctx.items)) {
    const st = itemStatus(item, ctx.completions, today, next);
    if (st.status !== "faellig") continue;
    const postponed = isPostponed(item, week);
    if (!postponed && st.due <= week.end) continue; // gehört in "Diese Woche"
    rows.push({ item, ...st, postponed });
  }
  rows.sort((a, b) => a.due.localeCompare(b.due) || (a.item.sort ?? 0) - (b.item.sort ?? 0) || a.item.name.localeCompare(b.item.name, "de"));
  return { week: next, assignee, rows };
}

/** Erledigungen der Bauteile aus ctx.items innerhalb der laufenden Woche, neueste zuerst. */
export function doneThisWeek(ctx, today) {
  const week = weekOf(today);
  const ids = new Set(ctx.items.map((i) => i.id));
  return ctx.completions
    .filter((c) => ids.has(c.item_id) && c.done_on >= week.start && c.done_on <= week.end)
    .sort((a, b) => b.done_on.localeCompare(a.done_on) || seq(b).localeCompare(seq(a)));
}

/** Übersicht "Alle Bauteile": je Bauteil Turnus, Status, letzte Erledigung, nächste Fälligkeit. */
export function overview(ctx, today) {
  const week = weekOf(today);
  return ctx.items.map((item) => ({ item, ...itemStatus(item, ctx.completions, today, week), postponed: isPostponed(item, week) }));
}

/** Gruppiert Zeilen nach Raum in der Raumreihenfolge; "Ganze Wohnung" zuerst. */
export function groupByRoom(rows, rooms) {
  const order = [...rooms].sort((a, b) => (a.is_whole_home ? -1 : 0) - (b.is_whole_home ? -1 : 0) || (a.sort ?? 0) - (b.sort ?? 0));
  return order.map((room) => ({ room, rows: rows.filter((r) => r.item.room_id === room.id) })).filter((g) => g.rows.length);
}

/** Name wie in der Datenbank verglichen: ohne Rand- und Mehrfach-Leerzeichen, Groß-/Kleinschreibung egal. */
export function normName(s) {
  return String(s ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * Aktives Bauteil mit demselben Namen im selben Raum (außer dem Bauteil selbst), sonst null.
 * Archivierte zählen nicht. Die Datenbank erzwingt dieselbe Regel (Index items_room_name_once).
 */
export function duplicateOf(items, { id = null, room_id, name }) {
  const n = normName(name);
  return items.find((i) => !i.archived && i.id !== id && i.room_id === room_id && normName(i.name) === n) ?? null;
}

// ---- Zustandsübergänge (rein, für Tests; die App ruft dafür die Datenbank) ----

/** Verschieben: "verschoben bis" = Montag der nächsten Woche. */
export function applyPostpone(item, today) {
  const next = nextWeekOf(today);
  return { ...item, postponed_until: next.start, postpone_count: (item.postpone_count ?? 0) + 1 };
}

export function applyUnpostpone(item) {
  return { ...item, postponed_until: null };
}

/** Erledigen: neue Erledigung, Verschiebung aufgehoben. */
export function applyComplete(item, completions, { person_id, done_on, id }) {
  return {
    item: { ...item, postponed_until: null },
    completions: [...completions, { id: id ?? completions.length + 1, item_id: item.id, person_id, done_on, created_at: String(completions.length + 1).padStart(6, "0") }],
  };
}

/** Rückgängig: letzte Erledigung des Bauteils entfernen; die vorherige gilt wieder. */
export function applyUndo(item, completions) {
  const last = lastCompletion(completions, item.id);
  if (!last) return completions;
  return completions.filter((c) => c !== last);
}

/** Datum/Person einer Erledigung nachträglich ändern (kein Datum in der Zukunft). */
export function applyEditCompletion(completions, id, patch, today) {
  if (patch.done_on && patch.done_on > today) throw new Error("Datum liegt in der Zukunft");
  return completions.map((c) => (c.id === id ? { ...c, ...patch } : c));
}
