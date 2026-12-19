// Hausputz – Oberfläche. Rechenlogik liegt in lib/logic.js (rein, getestet); Daten kommen per RPC aus Supabase.
import { SUPABASE_URL, SUPABASE_ANON_KEY } from "./config.js";
import {
  TURNUS_PRESETS, UNITS, addDays, weekOf, nextWeekOf, fmtDe, fmtWeek, turnusLabel, hasTurnus, isIsoDate,
  thisWeekList, nextWeekList, doneThisWeek, overview, groupByRoom, weeksToFreeze, lastCompletion,
  duplicateOf, normName, locationInWeek, presentIn,
} from "./lib/logic.js";

const VERSION = "1.2.3";
const RPC_TIMEOUT_MS = 20000; // hängende Anfragen (z. B. nach dem Aufwecken des iPhones) abbrechen
const GUIDE_MAX = 4000;       // Zeichen je Anleitung (wie in der Datenbank)
const $ = (sel, root = document) => root.querySelector(sel);
const LS = {
  get: (k, d = null) => { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// ---------- Token aus URL übernehmen ----------
// Der Token bleibt bewusst in der Adresse (?u=…): iOS übernimmt beim "Zum Home-Bildschirm" die aktuelle URL,
// und die installierte App hat einen eigenen localStorage, getrennt von Safari. Zusätzlich wird das Manifest
// zur Laufzeit mit einer start_url inklusive Token erzeugt (siehe installManifest).
const url = new URL(location.href);
if (url.searchParams.get("u")) LS.set("token", url.searchParams.get("u"));
const token = LS.get("token");
if (token && url.searchParams.get("u") !== token) {
  url.searchParams.set("u", token);
  history.replaceState({}, "", url.pathname + url.search + url.hash);
}

// ---------- Zustand ----------
/**
 * Stand vereinheitlichen: Vor Datenbank-Stand 3 gibt es keine Haushalte. Dann gilt ein einziger, stiller Haushalt
 * (ID 0), damit der Rest der App immer gleich rechnet.
 */
function normalize(st) {
  if (!st) return st;
  if (st.households?.length) return { ...st, frozen_all: st.frozen_all ?? {} };
  return {
    ...st, households: [{ id: 0, name: "", sort: 0, is_default: true }],
    rooms: (st.rooms ?? []).map((r) => ({ ...r, household_id: 0 })),
    absences: (st.absences ?? []).map((a) => ({ ...a, household_id: null })),
    frozen_all: { 0: st.frozen ?? {} },
  };
}

const S = {
  state: normalize(LS.get("cache:state")), stateAt: LS.get("cache:stateAt"),
  tab: LS.get("tab", "week"), showArchived: false, online: navigator.onLine, error: null,
  hid: null, // gewählter Haushalt, wird bei jedem Rendern bestimmt (siehe currentHousehold)
};
// Neue Version auf dem Server (siehe checkVersion): erkannte Version, Zeit der letzten Prüfung, Neuladen läuft
let newVersion = null, lastVersionCheck = 0, updating = false;

/** Heutiges Datum in Europe/Berlin als "YYYY-MM-DD" (unabhängig von der Gerätezeitzone). */
function today() {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

// ---------- API ----------
async function rpc(fn, params = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), RPC_TIMEOUT_MS);
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fn}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${SUPABASE_ANON_KEY}` },
      body: JSON.stringify(params),
      signal: ctl.signal,
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const e = new Error(body.message ?? `Fehler ${res.status}`);
      e.status = res.status; e.code = body.code;
      throw e;
    }
    return body;
  } finally { clearTimeout(timer); }
}

function setState(state) {
  S.state = normalize(state); S.stateAt = Date.now(); S.error = null;
  LS.set("cache:state", state); LS.set("cache:stateAt", S.stateAt);
}

let refreshing = null; // laufendes Neuladen; weitere Aufrufe warten auf dasselbe Ergebnis
function refreshState() {
  if (!token) return Promise.resolve();
  refreshing ??= loadState().finally(() => { refreshing = null; });
  return refreshing;
}
async function loadState() {
  try {
    const st = await rpc("api_state", { p_token: token });
    setState(st); S.online = true;
    render();
    await freezeFinishedWeeks();
  } catch (err) {
    if (err.status === 401 || err.status === 403) { S.error = err.message; S.state = null; }
    else S.online = false;
    render();
  }
}

// Solange eine Aktion läuft, löst kein weiterer Tipp eine zweite aus. Ohne diese Sperre hat jedes erneute
// Tippen auf "Speichern" (oder Enter plus Tipp) während einer langsamen Anfrage ein weiteres Bauteil angelegt.
let busy = false;
function setBusy(on) { busy = on; document.documentElement.classList.toggle("busy", on); }

/** Meldung dort zeigen, wo man gerade hinsieht: im offenen Formular, sonst als Toast. */
function report(form, msg) {
  if (form?.isConnected && form.querySelector("[data-error]")) showError(form, msg);
  else toast(msg);
}

function errorText(err) {
  if (err.code === "PGRST202") return "Die Datenbank ist noch nicht auf dem neuen Stand (SQL-Update in Supabase ausführen).";
  return err.message;
}

/** Aktion ausführen: nur online, nie zwei gleichzeitig; Ergebnis ist immer der neue Gesamtstand. */
async function act(fn, params, okMsg, { form = null } = {}) {
  if (busy) return false;
  if (!navigator.onLine) { S.online = false; render(); report(form, "Offline – Änderungen sind nur online möglich."); return false; }
  setBusy(true);
  try {
    const st = await rpc(fn, { p_token: token, ...params });
    S.online = true;
    if (st && st.items) setState(st);
    render();
    if (okMsg) toast(okMsg);
    return st ?? true;
  } catch (err) {
    if (err.status === 401 || err.status === 403) { S.error = err.message; S.state = null; render(); }
    else if (err.status && err.status < 500 && err.message) {
      report(form, errorText(err));
      if (err.status === 409) refreshState(); // Konflikt: Der Stand hier war veraltet
    } else {
      // Unklar, ob die Anfrage noch angekommen ist. Erneut versuchen ist sicher: Die Datenbank legt nichts doppelt an.
      S.online = false; render();
      report(form, "Keine Verbindung. Bitte gleich noch einmal versuchen.");
      refreshState();
    }
    return false;
  } finally { setBusy(false); }
}

/** Formular absenden: Knopf sperren und beschriften, Fehler im Formular zeigen. */
async function submitForm(form, fn, params, okMsg) {
  if (busy) return false;
  const btn = form.querySelector('button[type="submit"]');
  const label = btn?.innerHTML;
  if (btn) { btn.disabled = true; btn.textContent = "Speichert …"; }
  showError(form, "");
  try { return await act(fn, params, okMsg, { form }); }
  finally { if (btn?.isConnected) { btn.disabled = false; btn.innerHTML = label; } }
}

/** Abgeschlossene Wochen festschreiben, damit spätere Abwesenheiten sie nicht mehr ändern. */
async function freezeFinishedWeeks() {
  if (!S.state?.settings) return;
  let weeks = weeksToFreeze(planCtx(), today());
  if (!canHouseholds()) weeks = weeks.map(({ week_start, person_id }) => ({ week_start, person_id })); // Stand < 3 kennt keine Haushalte
  if (!weeks.length) return;
  try {
    const st = await rpc("api_freeze_weeks", { p_token: token, p_weeks: weeks.slice(-60) });
    setState(st); render();
  } catch {}
}

// ---------- Hilfen ----------
/** Was die Zuständigkeit bestimmt (für alle Haushalte gleich): Wechsel, Personen, Aufenthalte, festgeschriebene Wochen. */
function planCtx() {
  const st = S.state;
  return { settings: st.settings, persons: st.persons, absences: st.absences, households: st.households, frozen: st.frozen_all };
}
/** Rechen-Kontext eines Haushalts: seine Bauteile, seine Zuständigkeit. */
function ctx(hid = S.hid) {
  const rooms = new Set(roomsOf(hid).map((r) => r.id));
  return { ...planCtx(), household_id: hid, items: S.state.items.filter((i) => rooms.has(i.room_id)), completions: S.state.completions };
}
const roomsOf = (hid = S.hid) => S.state.rooms.filter((r) => r.household_id === hid);
const household = (id) => S.state?.households.find((h) => h.id === id);
const homeId = () => (S.state.households.find((h) => h.is_default) ?? S.state.households[0]).id;
const multi = () => S.state.households.length > 1;                // mehr als ein Haushalt angelegt
const canHouseholds = () => (S.state?.schema ?? 1) >= 3;          // Haushalte und "Bauteil kopieren" ab Datenbank-Stand 3

/** Gewählter Haushalt: die Wahl von heute, sonst der Haushalt, in dem ich diese Woche bin, sonst das Zuhause. */
function currentHousehold() {
  const pick = LS.get("household");
  if (pick && pick.day === today() && household(pick.id)) return pick.id;
  const mine = locationInWeek(planCtx(), S.state.me?.id, weekOf(today()));
  return household(mine) ? mine : homeId();
}
function chooseHousehold(id) { LS.set("household", { id, day: today() }); S.hid = id; }

const personName = (id) => S.state?.persons.find((p) => p.id === id)?.name ?? "–";
const roomName = (id) => S.state?.rooms.find((r) => r.id === id)?.name ?? "–";
/** "Küche" bzw. bei mehreren Haushalten "Küche (Alcaufar)". */
const roomLabel = (r) => (multi() ? `${r.name} (${household(r.household_id)?.name ?? "–"})` : r.name);
const isMe = (id) => S.state?.me?.id === id;
const fmtTime = (ms) => new Date(ms).toLocaleString("de-DE", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });

const canGuide = () => (S.state?.schema ?? 1) >= 2; // Anleitungen gibt es ab Datenbank-Stand 2

// Offene Sheets in Öffnungsreihenfolge; das letzte liegt oben. Ein modales Sheet verdeckt alles außerhalb,
// deshalb hängt der Toast immer im obersten offenen Sheet (sonst wäre jede Meldung unsichtbar).
const sheetStack = [];
function placeToast() {
  const el = $("#toast");
  const host = sheetStack.at(-1) ?? document.body;
  if (el.parentNode !== host) host.appendChild(el);
  el.classList.toggle("in-sheet", host !== document.body);
}

let toastTimer;
function toast(msg) {
  const el = $("#toast"); el.textContent = msg; placeToast(); el.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { el.hidden = true; }, 3200);
}

/** Kleiner Knopf in der Bauteil-Zeile, der die Anleitung öffnet (nur wenn eine eingetragen ist). */
function guideChip(it) {
  return canGuide() && it.instructions ? `<button type="button" class="flag guide" data-guide="${it.id}"><svg><use href="#i-guide"/></svg>Anleitung</button>` : "";
}

function lastText(last) {
  return last ? `zuletzt: <b>${esc(personName(last.person_id))}</b>, ${fmtDe(last.done_on)}` : "noch nie erledigt";
}

// ---------- Rendern ----------
function render() {
  const hasState = !!S.state;
  $("#view-login").hidden = !!token && hasState;
  $("#view-week").hidden = !(hasState && S.tab === "week");
  $("#view-next").hidden = !(hasState && S.tab === "next");
  $("#view-items").hidden = !(hasState && S.tab === "items");
  $("#tabs").hidden = !hasState;
  $("#btn-settings").hidden = !hasState;
  for (const b of document.querySelectorAll(".tab")) b.classList.toggle("active", b.dataset.tab === S.tab);
  if (hasState) S.hid = currentHousehold();
  renderHouseholds();

  const banner = $("#banner");
  if (!S.online && hasState) { banner.hidden = false; banner.textContent = `Offline – Stand vom ${fmtTime(S.stateAt)}. Änderungen sind nur online möglich.`; }
  else banner.hidden = true;

  if (!hasState) {
    $("#login-msg").textContent = S.error ? `${S.error}. Bitte einen gültigen persönlichen Link einfügen.` : (token ? (S.online ? "Lade …" : "Keine Verbindung. Der Stand wird geladen, sobald das Gerät online ist.") : "");
    return;
  }
  if (S.tab === "week") renderWeek();
  if (S.tab === "next") renderNext();
  if (S.tab === "items") renderItems();
}

/** Umschalter im Kopf: nur sichtbar, wenn es mehr als einen Haushalt gibt. */
function renderHouseholds() {
  const el = $("#households");
  const show = !!S.state && multi();
  el.hidden = !show;
  el.innerHTML = show ? S.state.households.map((h) => `<button type="button" class="hh ${h.id === S.hid ? "active" : ""}" data-household="${h.id}" aria-pressed="${h.id === S.hid}">${esc(h.name)}</button>`).join("") : "";
}

/** "Kai und Christina" – wer in der Woche dem gewählten Haushalt zugerechnet wird. */
function hereNames(week) {
  return presentIn(planCtx(), S.hid, week).map((id) => esc(personName(id))).join(" und ");
}

function headHtml({ label, week, assignee, extra }) {
  const noPlan = !S.state.settings;
  const who = noPlan ? "Kein Startmontag" : assignee ? `${esc(personName(assignee))} ist dran` : "Plan ruht";
  const here = !noPlan && multi() && assignee ? `<div class="sub">In ${esc(household(S.hid).name)}: ${hereNames(week)}</div>` : "";
  return `<div class="deco-card week-head">
    <div class="range">${label}</div><div class="dates">${fmtWeek(week)}</div>
    <div class="who ${assignee ? "" : "rest"}">${who}</div>${here}
    <div class="sub">${noPlan ? "Startmontag und Startperson unter ⚙ Einstellungen festlegen." : extra}</div>
  </div>`;
}

/** Warum der Plan ruht: bei mehreren Haushalten ist niemand hier, sonst sind alle abwesend. */
const restText = () => (multi() ? `Niemand in ${esc(household(S.hid).name)}` : "Alle abwesend");

function renderWeek() {
  const t = today();
  const c = ctx();
  const list = thisWeekList(c, t);
  const both = list.assignee === null && S.state.settings ? `${restText()} – die Fristen laufen weiter.` : "";
  const nextTxt = list.nextAssignee ? `Nächste Woche: <strong>${esc(personName(list.nextAssignee))}</strong>` : "Nächste Woche: Plan ruht";
  const openN = list.rows.length;
  $("#week-head").innerHTML = headHtml({
    label: "Diese Woche", week: list.week, assignee: list.assignee,
    extra: `${both || nextTxt} · ${openN === 0 ? "nichts offen" : openN === 1 ? "1 Bauteil offen" : `${openN} Bauteile offen`}`,
  });

  const groups = groupByRoom(list.rows, roomsOf());
  const hasAnyTurnus = c.items.some((i) => !i.archived && hasTurnus(i.turnus));
  $("#week-list").innerHTML = groups.length
    ? groups.map((g) => `<h3 class="section-title"><span>${esc(g.room.name)}</span></h3><div class="rows">${g.rows.map((r) => rowHtml(r, list)).join("")}</div>`).join("")
    : `<div class="empty"><div class="big">${hasAnyTurnus ? "Alles erledigt" : "Noch kein Turnus"}</div>${hasAnyTurnus ? "Diese Woche ist nichts mehr fällig." : "Unter „Bauteile“ jedem Bauteil einen Turnus geben – dann erscheint es hier."}</div>`;

  const done = doneThisWeek(c, t);
  $("#week-done").innerHTML = done.length
    ? `<div class="done-list">${done.map((d) => { const it = S.state.items.find((i) => i.id === d.item_id); return `<button type="button" class="item" data-completion="${d.id}"><span><svg style="color:var(--teal-2)"><use href="#i-check"/></svg> ${esc(it?.name ?? "?")}</span><span class="who">${esc(personName(d.person_id))}, ${fmtDe(d.done_on)}</span></button>`; }).join("")}</div>`
    : `<p class="muted small" style="text-align:center">Noch nichts erledigt.</p>`;
}

function rowHtml(r, list) {
  const it = r.item;
  const cls = r.openSince ? "overdue" : "";
  const flags = [];
  if (r.openSince) flags.push(`<span class="flag red">offen seit ${fmtDe(r.openSince, { weekday: false })}</span>`);
  if (r.postponeCount) flags.push(`<span class="flag grey">${r.postponeCount}× verschoben</span>`);
  let hint = "";
  if (r.hint) {
    const me = isMe(list.assignee);
    hint = `<div class="hint"><span>${me ? "Du hast" : esc(personName(list.assignee)) + " hat"} das letztes Mal gemacht – nächste Woche ist ${esc(personName(list.nextAssignee))} dran.</span><button type="button" class="btn small" data-postpone="${it.id}">Auf nächste Woche schieben</button></div>`;
  }
  return `<div class="row ${cls}" data-item="${it.id}">
    <span class="bar"></span>
    <div class="body"><div class="name">${esc(it.name)}</div><div class="meta">${lastText(r.last)} · fällig ${fmtDe(r.due)}</div>${flags.join("")}${guideChip(it)}</div>
    <div class="act"><button type="button" class="check" data-complete="${it.id}" aria-label="Erledigt"><svg><use href="#i-check"/></svg></button></div>
    ${hint}
  </div>`;
}

function renderNext() {
  const t = today();
  const list = nextWeekList(ctx(), t);
  const fromThis = list.rows.filter((r) => r.postponed).length;
  $("#next-head").innerHTML = headHtml({
    label: "Kommende Woche", week: list.week, assignee: list.assignee,
    extra: `${list.assignee === null && S.state.settings ? `${restText()}. ` : ""}${list.rows.length === 0 ? "Noch nichts eingeplant" : list.rows.length === 1 ? "1 Bauteil" : `${list.rows.length} Bauteile`}${fromThis ? ` · ${fromThis} verschoben` : ""}. Was diese Woche liegen bleibt, kommt automatisch dazu.`,
  });
  const groups = groupByRoom(list.rows, roomsOf());
  $("#next-list").innerHTML = groups.length
    ? groups.map((g) => `<h3 class="section-title"><span>${esc(g.room.name)}</span></h3><div class="rows">${g.rows.map((r) => `
      <div class="row ${r.postponed ? "postponed" : ""}" data-item="${r.item.id}">
        <span class="bar"></span>
        <div class="body"><div class="name">${esc(r.item.name)}</div><div class="meta">${lastText(r.last)} · fällig ${fmtDe(r.due)}</div>${r.postponed ? '<span class="flag gold">verschoben</span>' : ""}${guideChip(r.item)}</div>
        <div class="act">${r.postponed ? `<button type="button" class="btn small" data-unpostpone="${r.item.id}">Doch diese Woche</button>` : ""}</div>
      </div>`).join("")}</div>`).join("")
    : `<div class="empty"><div class="big">Frei</div>Nächste Woche ist bisher nichts fällig.</div>`;
}

function renderItems() {
  const t = today();
  const rows = overview(ctx(), t).filter((r) => S.showArchived || !r.item.archived);
  const groups = roomsOf()
    .map((room) => ({ room, rows: rows.filter((r) => r.item.room_id === room.id) }))
    .filter((g) => g.rows.length || !g.room.is_whole_home);
  const empty = `<div class="empty"><div class="big">Noch leer</div>${multi()
    ? `In ${esc(household(S.hid).name)} gibt es noch keine Räume und Bauteile. Lege sie hier an, oder hole Bauteile aus einem anderen Haushalt: dort das Bauteil antippen und „In anderen Raum kopieren“ wählen.`
    : "Lege oben Räume und Bauteile an."}</div>`;
  $("#items-list").innerHTML = !groups.length ? empty : groups.map((g) => `
    <div class="room-head"><h3 class="section-title"><span>${esc(g.room.name)}</span> <span class="count">${g.rows.length || ""}</span></h3>
      ${g.room.is_whole_home ? "" : `<button type="button" class="pen" data-room="${g.room.id}" aria-label="Raum umbenennen"><svg><use href="#i-edit"/></svg></button>`}</div>
    ${g.rows.length ? `<div class="rows">${g.rows.map(itemRowHtml).join("")}</div>` : `<p class="muted small" style="text-align:center">Keine Bauteile.</p>`}`).join("");
}

function itemRowHtml(r) {
  const it = r.item;
  let flag, cls;
  if (it.archived) { flag = '<span class="flag grey">archiviert</span>'; cls = "noturnus"; }
  else if (r.status === "kein_turnus") { flag = '<span class="flag grey">Turnus fehlt</span>'; cls = "noturnus"; }
  else if (r.status === "faellig") { flag = `<span class="flag ${r.openSince ? "red" : "gold"}">fällig ${fmtDe(r.due, { weekday: false })}</span>`; cls = r.openSince ? "overdue" : ""; }
  else { flag = `<span class="flag teal">erledigt · nächste ${fmtDe(r.due, { weekday: false })}</span>`; cls = "done"; }
  if (r.postponed) flag += '<span class="flag gold">verschoben</span>';
  return `<div class="row ${cls}" data-item="${it.id}">
    <span class="bar"></span>
    <div class="body"><div class="name">${esc(it.name)}</div><div class="meta">${hasTurnus(it.turnus) ? turnusLabel(it.turnus) : "kein Turnus"} · ${lastText(r.last)}</div>${flag}${guideChip(it)}</div>
    <div class="act"><button type="button" class="check" data-complete="${it.id}" aria-label="Erledigt" ${it.archived ? "disabled" : ""}><svg><use href="#i-check"/></svg></button></div>
  </div>`;
}

// ---------- Sheets ----------
function openSheet(id, html) {
  const dlg = $(id);
  const body = dlg.querySelector(".sheet-body");
  body.innerHTML = html;
  if (!dlg.open) { dlg.showModal(); sheetStack.push(dlg); placeToast(); }
  body.scrollTop = 0;
  return dlg;
}
/** Sheet schließen; ein gerade gezeigter Toast wandert vorher ins nächste offene Sheet bzw. auf die Seite. */
function closeDialog(dlg) {
  const i = sheetStack.indexOf(dlg);
  if (i >= 0) { sheetStack.splice(i, 1); placeToast(); }
  if (dlg.open) dlg.close();
  if (!sheetStack.length) applyUpdate(); // eine bereitliegende neue Version übernehmen, sobald kein Fenster mehr offen ist
}
function closeSheet(id) { closeDialog($(id)); }
// Sicherheitsnetz für Schließen ohne closeDialog (z. B. Escape-Taste)
document.addEventListener("close", (e) => { if (e.target instanceof HTMLDialogElement) closeDialog(e.target); }, true);
const head = (title) => `<div class="sheet-head"><h2>${esc(title)}</h2><button type="button" class="x" data-close aria-label="Schließen"><svg><use href="#i-close"/></svg></button></div>`;
const personOptions = (sel, onlyActive = false) => S.state.persons.filter((p) => !onlyActive || p.active).map((p) => `<option value="${p.id}" ${p.id === sel ? "selected" : ""}>${esc(p.name)}</option>`).join("");

function openItemSheet(itemId) {
  const it = S.state.items.find((i) => i.id === itemId);
  if (!it) return;
  const t = today();
  const r = overview({ ...ctx(), items: [it] }, t)[0];
  const week = weekOf(t);
  const next = nextWeekOf(t);
  const status = it.archived ? "archiviert" : r.status === "kein_turnus" ? "Turnus fehlt" : r.status === "faellig" ? `fällig ${fmtDe(r.due, { year: true })}${r.openSince ? " (offen seit " + fmtDe(r.openSince, { weekday: false }) + ")" : ""}` : `erledigt, nächste Fälligkeit ${fmtDe(r.due, { year: true })}`;
  const canPostpone = r.status === "faellig" && r.due <= week.end && !it.archived;
  const guideBtn = !canGuide() ? "" : it.instructions
    ? `<button type="button" class="btn" data-guide="${it.id}"><svg><use href="#i-guide"/></svg>Anleitung ansehen</button>`
    : `<button type="button" class="btn ghost" data-guide="${it.id}"><svg><use href="#i-guide"/></svg>Anleitung hinzufügen</button>`;
  openSheet("#dlg-item", `${head(it.name)}
    <div class="info">${esc(roomName(it.room_id))} · ${turnusLabel(it.turnus)}<br>${lastText(r.last)}<br><b>${status}</b>${it.postpone_count ? `<br>schon ${it.postpone_count}× verschoben` : ""}</div>
    <div class="actions">
      ${it.archived ? "" : `<button type="button" class="btn primary" data-complete="${it.id}"><svg><use href="#i-check"/></svg>Heute erledigt (${esc(S.state.me.name)})</button>
      <button type="button" class="btn" data-complete-custom="${it.id}">Anderes Datum / andere Person</button>`}
      ${it.instructions ? guideBtn : ""}
      ${canPostpone ? (r.postponed ? `<button type="button" class="btn" data-unpostpone="${it.id}"><svg><use href="#i-undo"/></svg>Verschiebung zurücknehmen</button>` : `<button type="button" class="btn" data-postpone="${it.id}">Auf nächste Woche schieben</button>`) : ""}
      <div class="pair">
        <button type="button" class="btn ghost" data-edit-completion="${it.id}" ${r.last ? "" : "disabled"}><svg><use href="#i-edit"/></svg>Letzte ändern</button>
        <button type="button" class="btn ghost" data-undo="${it.id}" ${r.last ? "" : "disabled"}><svg><use href="#i-undo"/></svg>Rückgängig</button>
      </div>
      ${it.instructions ? "" : guideBtn}
      <button type="button" class="btn ghost" data-edit-item="${it.id}">Bauteil bearbeiten</button>
      ${canHouseholds() ? `<button type="button" class="btn ghost" data-copy-item="${it.id}">In anderen Raum kopieren</button>` : ""}
    </div>`);
}

/** Bauteil in einen anderen Raum kopieren, auch in einen anderen Haushalt. */
function openCopy(itemId) {
  const it = S.state.items.find((i) => i.id === itemId);
  if (!it || !canHouseholds()) return;
  const st = S.state;
  const from = st.rooms.find((r) => r.id === it.room_id);
  const taken = (r) => r.id === it.room_id || !!duplicateOf(st.items, { room_id: r.id, name: it.name });
  // Vorauswahl: der gleichnamige Raum in einem anderen Haushalt (bzw. dessen Eintrag fürs Ganze), sonst der erste freie
  const twin = st.rooms.find((r) => r.household_id !== from?.household_id && !taken(r) && (from?.is_whole_home ? r.is_whole_home : normName(r.name) === normName(from?.name)));
  const pre = twin ?? st.rooms.find((r) => r.household_id !== from?.household_id && !taken(r)) ?? st.rooms.find((r) => !taken(r));
  const opt = (r) => `<option value="${r.id}" ${taken(r) ? "disabled" : ""} ${r.id === pre?.id ? "selected" : ""}>${esc(roomLabel(r))}${r.id === it.room_id ? " – hier liegt es" : taken(r) ? " – gibt es dort schon" : ""}</option>`;
  const options = multi()
    ? st.households.map((h) => `<optgroup label="${esc(h.name)}">${roomsOf(h.id).map(opt).join("")}</optgroup>`).join("")
    : roomsOf(homeId()).map(opt).join("");
  openSheet("#dlg-copy", `${head("Bauteil kopieren")}
    <div class="info"><b>${esc(it.name)}</b> · ${esc(from ? roomLabel(from) : "–")} · ${turnusLabel(it.turnus)}${it.instructions ? " · mit Anleitung" : ""}</div>
    <input type="hidden" name="item_id" value="${it.id}">
    <label class="field"><span>Kopieren nach</span><select name="room_id" required>${options}</select></label>
    <p class="muted small">Kopiert werden Name, Turnus und Anleitung. Die Kopie gilt als noch nie erledigt${pre ? "" : ". Es gibt keinen Raum, in dem dieses Bauteil noch fehlt"}.</p>
    <div class="error" data-error></div>
    <div class="actions"><button type="submit" class="btn primary" ${pre ? "" : "disabled"}>Kopieren</button></div>`);
}

/** Anleitung eines Bauteils: lesen, oder (edit bzw. noch leer) eintragen und ändern. */
function openGuide(itemId, edit = false) {
  const it = S.state.items.find((i) => i.id === itemId);
  if (!it || !canGuide()) return;
  const text = it.instructions ?? "";
  const editing = edit || !text;
  openSheet("#dlg-guide", `${head("Anleitung")}
    <div class="info"><b>${esc(it.name)}</b> · ${esc(roomName(it.room_id))}</div>
    <input type="hidden" name="item_id" value="${it.id}">
    ${editing ? `<label class="field"><span>So wird es gemacht</span><textarea name="text" rows="9" maxlength="${GUIDE_MAX}" placeholder="z. B. womit, in welcher Reihenfolge, worauf achten">${esc(text)}</textarea></label>
    <p class="muted small">${text ? "Leer speichern entfernt die Anleitung." : "Die Anleitung steht danach für alle beim Bauteil."}</p>
    <div class="error" data-error></div>
    <div class="actions"><button type="submit" class="btn primary">Speichern</button>${text ? `<button type="button" class="btn ghost" data-guide="${it.id}">Abbrechen</button>` : ""}</div>`
    : `<div class="guide-text">${esc(text)}</div>
    <div class="actions"><button type="button" class="btn" data-guide-edit="${it.id}"><svg><use href="#i-edit"/></svg>Bearbeiten</button><button type="button" class="btn ghost" data-close>Schließen</button></div>`}`);
}

function openEditItem(itemId) {
  const it = itemId ? S.state.items.find((i) => i.id === itemId) : null;
  const tn = it?.turnus;
  const hid = it ? S.state.rooms.find((r) => r.id === it.room_id)?.household_id ?? S.hid : S.hid;
  const roomOpts = roomsOf(hid).map((r) => `<option value="${r.id}" ${r.id === it?.room_id ? "selected" : ""}>${esc(r.name)}</option>`).join("");
  openSheet("#dlg-edit", `${head(it ? "Bauteil bearbeiten" : "Neues Bauteil")}
    <input type="hidden" name="id" value="${it?.id ?? ""}">
    <label class="field"><span>Name</span><input name="name" required maxlength="80" value="${esc(it?.name ?? "")}" placeholder="z. B. Böden saugen"></label>
    <label class="field"><span>Raum</span><select name="room_id">${roomOpts}</select></label>
    <div class="field"><span>Turnus</span>
      <div class="chips">
        <button type="button" class="chip ${!tn ? "active" : ""}" data-turnus="">Kein Turnus</button>
        ${TURNUS_PRESETS.map((p) => `<button type="button" class="chip ${tn && tn.n === p.n && tn.unit === p.unit ? "active" : ""}" data-turnus="${p.n}:${p.unit}">${p.label}</button>`).join("")}
      </div>
      <div class="turnus-free">
        <input name="turnus_n" type="number" min="1" max="999" inputmode="numeric" placeholder="Zahl" value="${tn ? tn.n : ""}">
        <select name="turnus_unit">${Object.entries(UNITS).map(([k, v]) => `<option value="${k}" ${tn?.unit === k ? "selected" : ""}>${v}</option>`).join("")}</select>
      </div>
    </div>
    ${it ? "" : `<div class="field-row">
      <label class="field"><span>Zuletzt erledigt am</span><input name="last_done_on" type="date" max="${today()}"></label>
      <label class="field"><span>Von</span><select name="last_person_id">${personOptions(S.state.me.id)}</select></label>
    </div>`}
    <div class="error" data-error></div>
    <div class="actions">
      <button type="submit" class="btn primary">Speichern</button>
      ${it ? `<button type="button" class="btn ${it.archived ? "ghost" : "danger"}" data-archive="${it.id}" data-archived="${it.archived ? 0 : 1}">${it.archived ? "Wieder aktivieren" : "Archivieren"}</button>` : ""}
    </div>`);
}

function openRoom(roomId) {
  const r = roomId ? S.state.rooms.find((x) => x.id === roomId) : null;
  openSheet("#dlg-room", `${head(r ? "Raum umbenennen" : "Neuer Raum")}
    <input type="hidden" name="id" value="${r?.id ?? ""}">
    <label class="field"><span>Name</span><input name="name" required maxlength="60" value="${esc(r?.name ?? "")}" placeholder="z. B. Abstellraum"></label>
    <div class="error" data-error></div>
    <div class="actions"><button type="submit" class="btn primary">Speichern</button></div>`);
}

/** Erledigung: neu mit Datum/Person (mode=new, itemId) oder bestehende ändern (mode=edit, completionId). */
function openCompletion({ itemId, completionId }) {
  const comp = completionId ? S.state.completions.find((c) => c.id === completionId) : null;
  const it = S.state.items.find((i) => i.id === (comp ? comp.item_id : itemId));
  if (!it) return;
  openSheet("#dlg-completion", `${head(comp ? "Erledigung ändern" : "Erledigt eintragen")}
    <div class="info"><b>${esc(it.name)}</b>${comp ? ` · bisher ${esc(personName(comp.person_id))}, ${fmtDe(comp.done_on, { year: true })}` : ""}</div>
    <input type="hidden" name="item_id" value="${it.id}"><input type="hidden" name="completion_id" value="${comp?.id ?? ""}">
    <div class="field-row">
      <label class="field"><span>Datum</span><input name="done_on" type="date" required max="${today()}" value="${comp?.done_on ?? today()}"></label>
      <label class="field"><span>Person</span><select name="person_id">${personOptions(comp?.person_id ?? S.state.me.id)}</select></label>
    </div>
    <div class="error" data-error></div>
    <div class="actions"><button type="submit" class="btn primary">Speichern</button></div>`);
}

function openSettings() {
  const st = S.state;
  const s = st.settings;
  const t = today();
  const week = weekOf(t);
  const abs = [...st.absences].sort((a, b) => b.from_date.localeCompare(a.from_date));
  const m = multi();
  const home = household(homeId());
  const placeOf = (a) => (a.household_id === null || a.household_id === undefined ? "unterwegs" : `in ${esc(household(a.household_id)?.name ?? "–")}`);
  const whereNow = (p) => { const loc = locationInWeek(planCtx(), p.id, week); return loc === null ? (m ? "diese Woche unterwegs" : "diese Woche abwesend") : m ? `diese Woche in ${esc(household(loc)?.name ?? "–")}` : "aktiv"; };
  const schema = st.schema ?? 1;
  openSheet("#dlg-settings", `${head("Einstellungen")}
    <h3 class="section-title"><span>${m ? "Aufenthalt und Abwesenheit" : "Abwesenheiten"}</span></h3>
    ${m ? `<p class="muted small">Ohne Eintrag ist man in ${esc(home.name)}. Wer woanders ist, trägt den Aufenthalt ein; daraus ergibt sich, wer wo zuständig ist.</p>` : ""}
    <div class="list">${abs.length ? abs.map((a) => `<div class="li"><div class="grow"><b>${esc(personName(a.person_id))}</b>${m ? ` · ${placeOf(a)}` : ""}<div class="sub">${fmtDe(a.from_date, { year: true })} – ${fmtDe(a.to_date, { year: true })}${a.to_date < t ? " · vorbei" : ""}</div></div><button type="button" class="btn small ghost" data-absence="${a.id}">Ändern</button></div>`).join("") : `<p class="muted small">${m ? "Keine Aufenthalte eingetragen." : "Keine Abwesenheiten eingetragen."}</p>`}</div>
    <div class="actions"><button type="button" class="btn" data-absence="new"><svg><use href="#i-plus"/></svg>${m ? "Aufenthalt eintragen" : "Abwesenheit eintragen"}</button></div>

    ${canHouseholds() ? `<h3 class="section-title"><span>Haushalte</span></h3>
    <div class="list">${st.households.map((h) => { const here = presentIn(planCtx(), h.id, week).map((id) => esc(personName(id))).join(" und "); return `<div class="li"><div class="grow"><b>${esc(h.name)}</b>${h.is_default ? " (Standard)" : ""}<div class="sub">${here ? `diese Woche: ${here}` : "diese Woche niemand"}</div></div><button type="button" class="btn small ghost" data-household-edit="${h.id}">Umbenennen</button></div>`; }).join("")}</div>
    <div class="actions"><button type="button" class="btn" data-household-edit="new"><svg><use href="#i-plus"/></svg>Haushalt anlegen</button></div>` : ""}

    <h3 class="section-title"><span>Personen</span></h3>
    <div class="list">${st.persons.map((p) => `<div class="li wrap ${p.active ? "" : "inactive"}"><div class="grow"><b>${esc(p.name)}</b>${isMe(p.id) ? " (ich)" : ""}<div class="sub">${p.active ? whereNow(p) : "deaktiviert"}</div></div>
      ${p.active ? `<button type="button" class="btn small ghost" data-regenerate="${p.id}">Neuer Link</button>` : ""}
      ${isMe(p.id) ? "" : `<button type="button" class="btn small ${p.active ? "danger" : ""}" data-person-active="${p.id}" data-to="${p.active ? "deactivate" : "activate"}">${p.active ? "Deaktivieren" : "Aktivieren"}</button>`}
    </div>`).join("")}</div>
    <div class="actions"><button type="button" class="btn" data-invite><svg><use href="#i-plus"/></svg>Person einladen</button>
      <button type="button" class="btn ghost" data-my-link><svg><use href="#i-share"/></svg>Meinen Link teilen</button></div>

    <h3 class="section-title"><span>Wochenwechsel</span></h3>
    <form id="form-settings">
      <div class="field-row">
        <label class="field"><span>Startmontag</span><input name="start_monday" type="date" required value="${s?.start_monday ?? week.start}"></label>
        <label class="field"><span>Startperson</span><select name="start_person_id">${personOptions(s?.start_person_id, true)}</select></label>
      </div>
      <p class="muted small">Ab dem Startmontag wechselt die Zuständigkeit jeden Montag${m ? ", solange ihr im selben Haushalt seid. Der Wechsel läuft über alle Haushalte durch" : ""}. Eine Änderung berechnet die Wochen ab diesem Datum neu.</p>
      <div class="error" data-error></div>
      <div class="actions"><button type="submit" class="btn primary">Speichern</button></div>
    </form>

    <p class="muted tiny" style="text-align:center;margin-top:18px">Hausputz ${VERSION}${newVersion ? ` (Version ${esc(newVersion)} liegt bereit)` : ""} · Stand geladen ${S.stateAt ? fmtTime(S.stateAt) : "–"} · <a href="#" data-reload style="color:inherit">neu laden</a>${schema >= 3 ? "" : `<br>Datenbank-Update steht noch aus (Stand ${schema} von 3): ${schema < 2 ? "Anleitungen, die Sperre gegen doppelte Bauteile, " : ""}Haushalte und „Bauteil kopieren“ fehlen bis dahin.`}</p>`);
}

function openAbsence(absId) {
  const a = absId ? S.state.absences.find((x) => x.id === absId) : null;
  const m = multi();
  const others = S.state.households.filter((h) => !h.is_default);
  // Vorauswahl "Wo": beim Ändern der Eintrag, sonst der gewählte Haushalt (wenn nicht das Zuhause), sonst der erste weitere
  const place = a ? a.household_id : (others.find((h) => h.id === S.hid) ?? others[0])?.id ?? null;
  const active = S.state.persons.filter((p) => p.active).length;
  const everyone = !a && canHouseholds() && active > 1 ? `<option value="">${active === 2 ? "Beide" : "Alle"}</option>` : "";
  openSheet("#dlg-absence", `${head(m ? (a ? "Aufenthalt ändern" : "Aufenthalt eintragen") : (a ? "Abwesenheit ändern" : "Abwesenheit eintragen"))}
    <input type="hidden" name="id" value="${a?.id ?? ""}">
    <label class="field"><span>Person</span><select name="person_id">${personOptions(a?.person_id ?? S.state.me.id, true)}${everyone}</select></label>
    ${m ? `<label class="field"><span>Wo</span><select name="household_id">${others.map((h) => `<option value="${h.id}" ${h.id === place ? "selected" : ""}>in ${esc(h.name)}</option>`).join("")}<option value="" ${place === null || place === undefined ? "selected" : ""}>unterwegs (nirgends zuständig)</option></select></label>` : ""}
    <div class="field-row">
      <label class="field"><span>Von</span><input name="from_date" type="date" required value="${a?.from_date ?? today()}"></label>
      <label class="field"><span>Bis</span><input name="to_date" type="date" required value="${a?.to_date ?? today()}"></label>
    </div>
    <p class="muted small">${m ? `Ohne Eintrag ist man in ${esc(household(homeId()).name)}. Eine Woche zählt für den Ort, an dem man mindestens 4 der 7 Tage ist.` : "Eine Woche zählt als abwesend, wenn mindestens 4 der 7 Tage fehlen."} Abgeschlossene Wochen ändern sich nicht mehr.</p>
    <div class="error" data-error></div>
    <div class="actions"><button type="submit" class="btn primary">Speichern</button>${a ? `<button type="button" class="btn danger" data-delete-absence="${a.id}">Löschen</button>` : ""}</div>`);
}

function openHousehold(id) {
  const h = id ? household(id) : null;
  openSheet("#dlg-household", `${head(h ? "Haushalt umbenennen" : "Haushalt anlegen")}
    <input type="hidden" name="id" value="${h?.id ?? ""}">
    <label class="field"><span>Name</span><input name="name" required maxlength="40" value="${esc(h?.name ?? "")}" placeholder="z. B. Alcaufar"></label>
    ${h ? "" : `<p class="muted small">Der neue Haushalt startet leer und bekommt eigene Räume, Bauteile und Erledigungen. Bauteile lassen sich aus einem anderen Haushalt kopieren. Zuständig ist dort, wer laut Aufenthalt da ist.</p>`}
    <div class="error" data-error></div>
    <div class="actions"><button type="submit" class="btn primary">Speichern</button></div>`);
}

function openInvite() {
  openSheet("#dlg-invite", `${head("Person einladen")}
    <label class="field"><span>Name</span><input name="name" required maxlength="60" placeholder="z. B. Christina"></label>
    <p class="muted small">Es entsteht ein persönlicher Link, den du direkt teilen kannst.</p>
    <div class="error" data-error></div>
    <div class="actions"><button type="submit" class="btn primary">Link erzeugen</button></div>`);
}

function linkFor(tok) {
  return `${location.origin}${location.pathname}?u=${tok}`;
}
function openLink(title, name, tok) {
  const link = linkFor(tok);
  openSheet("#dlg-invite", `${head(title)}
    <p class="small">Persönlicher Link für <b>${esc(name)}</b>. Am iPhone in Safari öffnen und dann „Zum Home-Bildschirm“.</p>
    <div class="link-box">${esc(link)}</div>
    <div class="actions">
      <button type="button" class="btn primary" data-share="${esc(link)}" data-name="${esc(name)}"><svg><use href="#i-share"/></svg>Teilen</button>
      <button type="button" class="btn" data-copy="${esc(link)}">Kopieren</button>
      <button type="button" class="btn ghost" data-close>Fertig</button>
    </div>`);
}

function confirm(title, text, okLabel, onOk, danger = true) {
  openSheet("#dlg-confirm", `${head(title)}<p>${text}</p>
    <div class="actions"><button type="submit" class="btn ${danger ? "danger" : "primary"}">${esc(okLabel)}</button><button type="button" class="btn ghost" data-close>Abbrechen</button></div>`);
  $("#form-confirm").onsubmit = (e) => { e.preventDefault(); closeSheet("#dlg-confirm"); onOk(); };
}

async function share(link, name) {
  const data = { title: "Hausputz", text: `Dein persönlicher Link zum Putzplan, ${name}:`, url: link };
  if (navigator.share) { try { await navigator.share(data); return; } catch { /* abgebrochen */ return; } }
  await copy(link);
}
async function copy(text) {
  try { await navigator.clipboard.writeText(text); toast("Link kopiert."); } catch { toast("Kopieren nicht möglich – Link markieren und manuell kopieren."); }
}

// ---------- Aktionen ----------
async function complete(itemId) {
  const it = S.state.items.find((i) => i.id === itemId);
  const ok = await act("api_complete", { p_item_id: itemId }, it ? `${it.name}: erledigt.` : "Erledigt.");
  if (ok) closeSheet("#dlg-item");
}
async function postpone(itemId) {
  const next = nextWeekOf(today());
  const ok = await act("api_postpone", { p_item_id: itemId, p_until: next.start }, "Auf nächste Woche geschoben.");
  if (ok) closeSheet("#dlg-item");
}
async function unpostpone(itemId) {
  const ok = await act("api_postpone", { p_item_id: itemId, p_until: null }, "Verschiebung zurückgenommen.");
  if (ok) closeSheet("#dlg-item");
}
function undo(itemId) {
  const last = lastCompletion(S.state.completions, itemId);
  if (!last) return;
  confirm("Rückgängig", `Die Erledigung vom ${fmtDe(last.done_on, { year: true })} (${esc(personName(last.person_id))}) wird gelöscht. Die vorherige gilt dann wieder.`, "Löschen", async () => {
    const ok = await act("api_undo_completion", { p_item_id: itemId }, "Erledigung gelöscht.");
    if (ok) closeSheet("#dlg-item");
  });
}

function formData(form) { return Object.fromEntries(new FormData(form).entries()); }
function showError(form, msg) { const el = form.querySelector("[data-error]"); if (el) el.textContent = msg ?? ""; }

// ---------- Ereignisse ----------
document.addEventListener("click", async (e) => {
  const el = e.target.closest("[data-tab],[data-complete],[data-complete-custom],[data-postpone],[data-unpostpone],[data-undo],[data-edit-completion],[data-edit-item],[data-guide],[data-guide-edit],[data-item],[data-completion],[data-room],[data-close],[data-absence],[data-regenerate],[data-person-active],[data-invite],[data-my-link],[data-share],[data-copy],[data-archive],[data-turnus],[data-delete-absence],[data-reload],[data-household],[data-household-edit],[data-copy-item]");
  if (!el) {
    // Tipp auf den Hintergrund eines Sheets schließt es
    if (e.target instanceof HTMLDialogElement) closeDialog(e.target);
    return;
  }
  const d = el.dataset;
  const num = (v) => Number(v);
  if (d.tab) { S.tab = d.tab; LS.set("tab", S.tab); render(); return; }
  if (d.household) { chooseHousehold(num(d.household)); render(); window.scrollTo(0, 0); return; }
  if (d.householdEdit) { openHousehold(d.householdEdit === "new" ? null : num(d.householdEdit)); return; }
  if (d.copyItem) { openCopy(num(d.copyItem)); return; }
  if (d.close !== undefined) { closeDialog(el.closest("dialog")); return; }
  if (d.reload !== undefined) {
    e.preventDefault();
    await checkVersion(true);                 // liegt eine neue Version bereit, lädt das Schließen des Fensters sie
    closeSheet("#dlg-settings");
    if (updating) return;
    await refreshState(); toast(S.online ? "Stand neu geladen." : "Keine Verbindung.");
    return;
  }
  if (d.complete) { await complete(num(d.complete)); return; }
  if (d.completeCustom) { openCompletion({ itemId: num(d.completeCustom) }); return; }
  if (d.postpone) { await postpone(num(d.postpone)); return; }
  if (d.unpostpone) { await unpostpone(num(d.unpostpone)); return; }
  if (d.undo) { undo(num(d.undo)); return; }
  if (d.editCompletion) { const last = lastCompletion(S.state.completions, num(d.editCompletion)); if (last) openCompletion({ completionId: last.id }); return; }
  if (d.editItem) { openEditItem(num(d.editItem)); return; }
  if (d.completion) { openCompletion({ completionId: num(d.completion) }); return; }
  if (d.room) { openRoom(num(d.room)); return; }
  if (d.guideEdit) { openGuide(num(d.guideEdit), true); return; }
  if (d.guide) { openGuide(num(d.guide)); return; }
  if (d.item) { openItemSheet(num(d.item)); return; }
  if (d.absence) { openAbsence(d.absence === "new" ? null : num(d.absence)); return; }
  if (d.invite !== undefined) { openInvite(); return; }
  if (d.myLink !== undefined) { openLink("Mein Link", S.state.me.name, token); return; }
  if (d.share) { await share(d.share, d.name); return; }
  if (d.copy) { await copy(d.copy); return; }
  if (d.turnus !== undefined) {
    const form = el.closest("form");
    for (const c of form.querySelectorAll(".chip")) c.classList.toggle("active", c === el);
    const [n, unit] = d.turnus.split(":");
    form.turnus_n.value = n ?? ""; if (unit) form.turnus_unit.value = unit;
    return;
  }
  if (d.archive) {
    const it = S.state.items.find((i) => i.id === num(d.archive));
    const toArchived = d.archived === "1";
    const run = async () => {
      const ok = await act("api_save_item", { p_id: it.id, p_name: it.name, p_room_id: it.room_id, p_turnus_n: it.turnus?.n ?? null, p_turnus_unit: it.turnus?.unit ?? null, p_archived: toArchived }, toArchived ? "Archiviert." : "Wieder aktiv.");
      if (ok) { closeSheet("#dlg-edit"); closeSheet("#dlg-item"); }
    };
    if (toArchived) confirm("Archivieren", `„${esc(it.name)}“ verschwindet aus allen Listen. Die Historie bleibt erhalten; unter „Archiv“ lässt es sich wieder aktivieren.`, "Archivieren", run);
    else run();
    return;
  }
  if (d.deleteAbsence) {
    confirm("Abwesenheit löschen", "Der Eintrag wird entfernt. Abgeschlossene Wochen ändern sich nicht.", "Löschen", async () => {
      const ok = await act("api_delete_absence", { p_id: num(d.deleteAbsence) }, "Gelöscht.");
      if (ok) { closeSheet("#dlg-absence"); openSettings(); }
    });
    return;
  }
  if (d.regenerate) {
    const p = S.state.persons.find((x) => x.id === num(d.regenerate));
    confirm("Neuen Link erzeugen", `Der bisherige Link von <b>${esc(p.name)}</b> wird ungültig${isMe(p.id) ? " – auch auf diesem Gerät, der neue wird hier sofort übernommen" : ""}. Den neuen Link anschließend teilen.`, "Neuen Link erzeugen", async () => {
      const res = await act("api_person_action", { p_id: p.id, p_action: "regenerate" });
      if (!res) return;
      if (isMe(p.id)) { LS.set("token", res.token); const u = new URL(location.href); u.searchParams.set("u", res.token); location.replace(u.href); return; }
      openLink("Neuer Link", p.name, res.token);
    });
    return;
  }
  if (d.personActive) {
    const p = S.state.persons.find((x) => x.id === num(d.personActive));
    const run = async () => { const ok = await act("api_person_action", { p_id: p.id, p_action: d.to }, d.to === "deactivate" ? "Deaktiviert." : "Aktiviert."); if (ok) openSettings(); };
    if (d.to === "deactivate") confirm("Deaktivieren", `<b>${esc(p.name)}</b> kann die App dann nicht mehr öffnen und wird nicht mehr eingeplant. Erledigungen bleiben erhalten.`, "Deaktivieren", run);
    else run();
  }
});

// Formulare
$("#form-edit").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target, v = formData(f);
  const n = v.turnus_n ? Number(v.turnus_n) : null;
  if (v.turnus_n && (!Number.isInteger(n) || n < 1)) return showError(f, "Turnus: Zahl ab 1 oder leer lassen.");
  if (v.last_done_on && !isIsoDate(v.last_done_on)) return showError(f, "Datum ungültig.");
  const id = v.id ? Number(v.id) : null;
  const archived = id ? !!S.state.items.find((i) => i.id === id)?.archived : false; // Bearbeiten ändert den Archiv-Status nicht
  const roomId = Number(v.room_id);
  if (!archived && duplicateOf(S.state.items, { id, room_id: roomId, name: v.name })) return showError(f, "Dieses Bauteil gibt es in diesem Raum schon.");
  const params = { p_id: id, p_name: v.name, p_room_id: roomId, p_turnus_n: n, p_turnus_unit: n ? v.turnus_unit : null, p_archived: archived };
  if (!id) { params.p_last_done_on = v.last_done_on || null; params.p_last_person_id = v.last_done_on ? Number(v.last_person_id) : null; }
  let saved = !!(await submitForm(f, "api_save_item", params, "Gespeichert."));
  if (!saved && !id && !S.online) {
    // Die Verbindung riss beim Anlegen ab: Die Anfrage kann trotzdem angekommen sein. Erst nachsehen.
    await refreshState();
    saved = S.online && !!S.state && !!duplicateOf(S.state.items, { room_id: roomId, name: v.name });
    if (saved) toast("Gespeichert.");
  }
  if (saved) { closeSheet("#dlg-edit"); closeSheet("#dlg-item"); }
});
$("#form-room").addEventListener("submit", async (e) => {
  e.preventDefault();
  const v = formData(e.target);
  const params = { p_id: v.id ? Number(v.id) : null, p_name: v.name };
  if (canHouseholds() && !v.id) params.p_household_id = S.hid; // neuer Raum im gewählten Haushalt
  const ok = await submitForm(e.target, "api_save_room", params, "Gespeichert.");
  if (ok) closeSheet("#dlg-room");
});
$("#form-copy").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target, v = formData(f);
  const room = S.state.rooms.find((r) => r.id === Number(v.room_id));
  if (!room) return showError(f, "Bitte einen Raum wählen.");
  const ok = await submitForm(f, "api_copy_item", { p_item_id: Number(v.item_id), p_room_id: room.id }, `Kopiert nach ${roomLabel(room)}.`);
  if (ok) { closeSheet("#dlg-copy"); closeSheet("#dlg-item"); }
});
$("#form-household").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target, v = formData(f);
  const st = await submitForm(f, "api_save_household", { p_id: v.id ? Number(v.id) : null, p_name: v.name }, v.id ? "Gespeichert." : "Haushalt angelegt.");
  if (!st) return;
  closeSheet("#dlg-household");
  if (v.id) { openSettings(); return; }
  // Neuer Haushalt: gleich dorthin wechseln, zum Anlegen der Räume und Bauteile
  const created = S.state.households.find((h) => normName(h.name) === normName(v.name));
  if (created) { chooseHousehold(created.id); S.tab = "items"; LS.set("tab", S.tab); }
  closeSheet("#dlg-settings");
  render();
});
$("#form-completion").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target, v = formData(f);
  if (!isIsoDate(v.done_on) || v.done_on > today()) return showError(f, "Datum ungültig oder in der Zukunft.");
  const ok = v.completion_id
    ? await submitForm(f, "api_edit_completion", { p_id: Number(v.completion_id), p_done_on: v.done_on, p_person_id: Number(v.person_id) }, "Erledigung geändert.")
    : await submitForm(f, "api_complete", { p_item_id: Number(v.item_id), p_done_on: v.done_on, p_person_id: Number(v.person_id) }, "Erledigt eingetragen.");
  if (ok) { closeSheet("#dlg-completion"); closeSheet("#dlg-item"); }
});
$("#form-guide").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target, v = formData(f);
  if (v.text === undefined) return; // Leseansicht hat kein Textfeld
  const id = Number(v.item_id);
  const text = v.text.trim();
  const had = !!S.state.items.find((i) => i.id === id)?.instructions;
  if (!text && !had) return closeSheet("#dlg-guide"); // nichts eingetragen, nichts zu speichern
  if (text.length > GUIDE_MAX) return showError(f, `Höchstens ${GUIDE_MAX} Zeichen.`);
  const ok = await submitForm(f, "api_save_instructions", { p_item_id: id, p_text: text }, text ? "Anleitung gespeichert." : "Anleitung entfernt.");
  if (!ok) return;
  if ($("#dlg-item").open) openItemSheet(id); // Knopf "Anleitung ansehen/hinzufügen" im Sheet darunter aktualisieren
  if (text) openGuide(id); else closeSheet("#dlg-guide");
});
$("#form-absence").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target, v = formData(f);
  if (!isIsoDate(v.from_date) || !isIsoDate(v.to_date) || v.to_date < v.from_date) return showError(f, "„Bis“ muss am oder nach „Von“ liegen.");
  const params = { p_id: v.id ? Number(v.id) : null, p_person_id: v.person_id ? Number(v.person_id) : null, p_from: v.from_date, p_to: v.to_date };
  if (canHouseholds()) params.p_household_id = v.household_id ? Number(v.household_id) : null; // leer = unterwegs
  const ok = await submitForm(f, "api_save_absence", params, "Gespeichert.");
  if (ok) { closeSheet("#dlg-absence"); openSettings(); }
});
$("#form-invite").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = e.target.querySelector("[name=name]");
  if (!input) return; // Link-Ansicht hat kein Namensfeld
  const res = await submitForm(e.target, "api_invite", { p_name: input.value });
  if (!res) return;
  await refreshState();
  openLink("Einladung", res.name, res.token);
});
document.addEventListener("submit", async (e) => {
  if (e.target.id !== "form-settings") return;
  e.preventDefault();
  const f = e.target, v = formData(f);
  if (!isIsoDate(v.start_monday)) return showError(f, "Datum ungültig.");
  const dow = new Date(v.start_monday + "T00:00:00Z").getUTCDay();
  if (dow !== 1) return showError(f, `Das ist kein Montag. Nächster Montag: ${fmtDe(addDays(v.start_monday, (8 - dow) % 7 || 7), { year: true })}`);
  const ok = await submitForm(f, "api_save_settings", { p_start_monday: v.start_monday, p_start_person_id: Number(v.start_person_id) }, "Wochenwechsel gespeichert.");
  if (ok) closeSheet("#dlg-settings");
});

$("#btn-settings").addEventListener("click", openSettings);
$("#btn-new-item").addEventListener("click", () => openEditItem(null));
$("#btn-new-room").addEventListener("click", () => openRoom(null));
$("#show-archived").addEventListener("change", (e) => { S.showArchived = e.target.checked; renderItems(); });
$("#login-btn").addEventListener("click", () => {
  const raw = $("#login-input").value.trim();
  let tok = raw;
  try { tok = new URL(raw).searchParams.get("u") ?? raw; } catch {}
  if (!/^[0-9a-fA-F]{16,64}$/.test(tok)) { $("#login-msg").textContent = "Das sieht nicht nach einem persönlichen Link aus."; return; }
  LS.set("token", tok);
  const u = new URL(location.href); u.searchParams.set("u", tok); location.replace(u.href);
});

// Abgleich beim Öffnen, bei Rückkehr in die App und bei Netzwechsel
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") { refreshState(); checkVersion(); } });
window.addEventListener("online", () => { S.online = true; refreshState(); });
window.addEventListener("offline", () => { S.online = false; render(); });

if ("serviceWorker" in navigator) navigator.serviceWorker.register("./sw.js").catch(() => {});

// ---------- Neue Version übernehmen ----------
// Eine installierte App bleibt auf dem iPhone oft tagelang im Speicher: Beim Antippen wird sie nur fortgesetzt und
// lädt nichts neu. Deshalb fragt sie beim Start und bei jeder Rückkehr den Server nach seiner Version (version.json)
// und lädt sich bei einer Abweichung selbst neu. Das geschieht nur, wenn kein Fenster offen ist und nichts gespeichert
// wird, und je Version höchstens einmal in 10 Minuten, damit nie ein Neulade-Kreis entsteht.
const UPDATE_RETRY_MS = 10 * 60 * 1000;

async function checkVersion(force = false) {
  if (!navigator.onLine) return;
  if (!force && Date.now() - lastVersionCheck < 60 * 1000) return applyUpdate();
  lastVersionCheck = Date.now();
  try {
    const res = await fetch("./version.json", { cache: "no-store" });
    if (!res.ok) return;
    const v = (await res.json()).version;
    newVersion = typeof v === "string" && v !== VERSION ? v : null;
  } catch { return; /* keine Verbindung oder Datei fehlt: beim nächsten Mal */ }
  await applyUpdate();
}

async function applyUpdate() {
  if (!newVersion || updating || busy || sheetStack.length) return;
  const tried = LS.get("updateTried");
  if (tried && tried.version === newVersion && Date.now() - tried.at < UPDATE_RETRY_MS) return; // schon versucht
  updating = true;
  LS.set("updateTried", { version: newVersion, at: Date.now() });
  try {
    // Erst den Service Worker erneuern: Der neue fragt bei jedem Laden den Server, so kommt sicher der neue Stand.
    const sw = navigator.serviceWorker;
    const reg = await sw?.getRegistration();
    if (reg) {
      const changed = new Promise((resolve) => sw.addEventListener("controllerchange", resolve, { once: true }));
      await reg.update();
      if (reg.installing || reg.waiting) await Promise.race([changed, new Promise((resolve) => setTimeout(resolve, 4000))]);
    }
  } catch { /* dann eben ohne */ }
  location.reload();
}

// Manifest zur Laufzeit mit persönlicher start_url erzeugen, damit die installierte App mit Token startet.
function installManifest() {
  if (!token) return;
  const base = location.origin + location.pathname.replace(/[^/]*$/, "");
  const manifest = {
    name: "Hausputz", short_name: "Hausputz", id: base, scope: base,
    start_url: `${base}?u=${token}`, display: "standalone", orientation: "portrait",
    background_color: "#0f1a1e", theme_color: "#0f1a1e", lang: "de",
    icons: [
      { src: `${base}icons/icon-v2-192.png`, sizes: "192x192", type: "image/png", purpose: "any" },
      { src: `${base}icons/icon-v2-512.png`, sizes: "512x512", type: "image/png", purpose: "any" },
      { src: `${base}icons/icon-v2-512-maskable.png`, sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  };
  const link = document.querySelector('link[rel="manifest"]') ?? Object.assign(document.createElement("link"), { rel: "manifest" });
  link.href = "data:application/manifest+json;charset=utf-8," + encodeURIComponent(JSON.stringify(manifest));
  if (!link.parentNode) document.head.appendChild(link);
}
installManifest();

render();
refreshState();
checkVersion();
