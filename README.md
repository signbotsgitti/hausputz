# Hausputz

Installierbare PWA fürs iPhone: Putzplan für Kai und Christina. Auf einen Blick, was diese Woche zu putzen ist
und wer dran ist, was nächste Woche ansteht und wann jedes Bauteil zuletzt erledigt wurde. Kein Passwort, keine
Push-Nachrichten, keine Statistik.

- **Frontend:** statische PWA ohne Build-Schritt (`public/`), mobil zuerst, Deutsch, hell/dunkel nach System
- **Hosting:** GitHub Pages direkt aus dem Repo (Workflow: Tests, dann Deployment)
- **Daten:** Supabase Postgres. Zugriff ausschließlich über `api_*`-Funktionen (security definer) mit persönlichem
  Token; alle Tabellen haben Row Level Security ohne Policies. Im Repo stehen nur Projekt-URL und öffentlicher Key.
- **Zugang:** persönlicher Link `?u=<token>` je Person, Token im localStorage
- **Rechenlogik** (Fälligkeit, Wochenzuständigkeit, Fairness, Verschieben) in `public/lib/logic.js`, rein und mit
  `node --test` getestet (`test/logic.test.mjs`); die SQL-API wird auf PGlite getestet (`test/api.test.mjs`)

> **Hinweis zum Ablageort:** Dieser Ordner entstand im Repo `Schwimmgrueppchen`, weil die Sitzung kein neues
> Repo anlegen durfte. Er ist vollständig eigenständig: Inhalt dieses Ordners in ein neues Repo `hausputz`
> kopieren (inklusive `.github/`), dann gilt die Anleitung unten 1:1. Die Workflows laufen erst im eigenen Repo.
> Umzug Schritt für Schritt: `docs/2026-12-03-UMZUG-neues-Repo.md`.

## Schnellstart (lokal, ohne Supabase)

```bash
npm install
npm test            # Rechenlogik + SQL-API (läuft auf PGlite, einer Postgres-Variante in Node)
npm run dev         # Dev-Server, Link mit Token steht in der Konsole
```

Der Dev-Server bildet die Supabase-RPC-Schnittstelle auf einer PGlite-Datenbank nach (Daten nur im Speicher).
`DEV_TODAY=2026-12-16 npm run dev` setzt das Datenbank-Datum; die App selbst nimmt das Gerätedatum (Europe/Berlin).

## Übergabe: Schritt für Schritt

Kosten: 0 €. Alles läuft im Browser.

### 1. Supabase-Projekt anlegen und SQL-Skript ausführen
1. https://supabase.com/dashboard → „New project“, Name z. B. `hausputz`, Region `Central EU (Frankfurt)`.
   Das Datenbank-Passwort wird in der App nicht gebraucht.
2. „SQL Editor“ → „New query“ → kompletten Inhalt von `supabase/2026-12-03-schema.sql` einfügen → „Run“.
   Das Skript ist idempotent (mehrfach ausführbar) und legt beim ersten Lauf an: Kai, die Räume, alle Bauteile mit
   Start-Turnus (Tabelle unten) und die Einstellungen (Startmontag = Montag der laufenden Woche, Startperson Kai).
   Da noch keine Erledigung eingetragen ist, gelten alle Bauteile zunächst als sofort fällig. Tipp: In der ersten Woche
   je Bauteil entweder erledigen oder unter „Bauteile“ → Bauteil → „Anderes Datum / andere Person“ das letzte
   tatsächliche Datum eintragen; danach rechnet alles normal weiter.
3. Kontrolle: „Table Editor“ → `persons` zeigt Kai.

### 2. Projekt-URL und öffentlichen Schlüssel in `config.js` eintragen
1. „Project Settings“ → „API Keys“: **Project URL** und **Publishable key** (`sb_publishable_…`, bei älteren
   Projekten „anon public“) kopieren. **Niemals** den Secret/`service_role`-Key verwenden.
2. In `public/config.js` eintragen und committen:
   ```js
   export const SUPABASE_URL = "https://xxxxxxxx.supabase.co";
   export const SUPABASE_ANON_KEY = "sb_publishable_…";
   ```

### 3. GitHub Pages aktivieren
1. Repo auf GitHub → „Settings“ → „Pages“ → „Source“: **GitHub Actions**. (Der Workflow versucht das zwar selbst,
   das Token einer Action darf die Pages-Site aber meist nicht anlegen; dann schlägt der Schritt „configure-pages“
   fehl, bis die Quelle von Hand gesetzt ist. Danach den Lauf unter „Actions“ mit „Re-run jobs“ wiederholen.)
2. Der Workflow `.github/workflows/pages.yml` läuft bei jedem Push auf `main`: erst `npm test`, dann Deployment von
   `public/`. URL: `https://<github-name>.github.io/hausputz/`.
3. **GitHub Free:** Pages gibt es nur für öffentliche Repos. Das Repo enthält deshalb nichts Geheimes: nur
   Projekt-URL und öffentlichen Key, nie Tokens (sie entstehen in der Datenbank).

### 4. Wachhalte-Workflow einrichten
Supabase pausiert kostenlose Projekte nach 7 Tagen ohne Datenbankaktivität. `.github/workflows/keepalive.yml` ruft
täglich die harmlose Funktion `api_ping` dreimal auf. URL und Key liest er aus `public/config.js`; Secrets sind
nicht nötig.
1. „Actions“ → „Supabase wachhalten“ → „Run workflow“ zum Testen; der Lauf muss grün sein.
2. **60-Tage-Falle:** GitHub schaltet Zeitplan-Workflows in öffentlichen Repos nach 60 Tagen ohne Repo-Aktivität ab.
   Der Workflow schreibt deshalb am 1. jedes Monats einen Zeitstempel nach `.github/keepalive/last-run.txt` (ein
   kleiner Commit = Aktivität). Sollte er trotzdem einmal abgeschaltet sein: „Actions“ → „Supabase wachhalten“ →
   gelber Hinweis „This scheduled workflow is disabled“ → **Enable workflow**.

### 5. Kais persönlichen Link abrufen, Christina einladen
1. Supabase „SQL Editor“: `select name, token from public.persons;`
2. Kais Link = `https://<github-name>.github.io/hausputz/?u=<token>` (den Token nie ins Repo schreiben).
3. Link am iPhone in Safari öffnen. Dann ⚙ Einstellungen → „Person einladen“ → Name „Christina“ → „Teilen“.
   Jede Person kann später Links neu erzeugen („Neuer Link“, der alte wird ungültig) und Personen deaktivieren.

### 6. App auf dem iPhone zum Home-Bildschirm hinzufügen und Anmeldung prüfen
Safari und die installierte App haben getrennten Speicher. Darum bleibt der Token bewusst in der Adresse (`?u=…`),
und die App erzeugt das Manifest zur Laufzeit mit einer `start_url`, die den Token enthält.
**Abnahmepunkt auf dem echten iPhone:**
1. Persönlichen Link in Safari öffnen → der Wochenplan erscheint.
2. Teilen-Symbol → „Zum Home-Bildschirm“. Der Dialog zeigt das Icon als Vorschau (goldene Sprühflasche auf dunklem Grund).
   Erst „Hinzufügen“ tippen, wenn die Vorschau stimmt: Das iPhone kopiert das Icon in diesem Moment einmalig und
   aktualisiert es später nie. Zeigt der Home-Bildschirm stattdessen einen grauen Kasten mit Buchstaben, das Symbol
   löschen und den Schritt wiederholen. Zeigt die Vorschau ein altes Icon: Einstellungen → Safari → Erweitert →
   Websitedaten → nur `signbotsgitti.github.io` löschen, iPhone neu starten, Schritt 1 und 2 wiederholen.
3. App vom Home-Bildschirm starten: Der Wochenplan muss sofort erscheinen, **ohne** das Feld „Persönlichen Link
   einfügen“. Erscheint das Feld doch: Link hineinkopieren (oder aus Safari „Meinen Link teilen“), „Öffnen“ – ab dann
   bleibt die Anmeldung in der App gespeichert.
4. App schließen und erneut öffnen: Stand bleibt. Flugmodus: letzter Stand mit Zeitstempel bleibt lesbar, Änderungen
   zeigen einen Hinweis.

### Datenbank aktualisieren (bei jeder Änderung am Schema)
Die App wird durch den Push auf `main` aktualisiert, die Datenbank nicht. Dafür das Update-Skript des neuen Stands
ausführen (`supabase/<datum>-update-standN.sql`, kurz): Supabase → „SQL Editor“ → „New query“ → gesamten Inhalt
einfügen → „Run“ (die Rückfrage wegen „destructive operations“ bestätigen). Gleichwertig ist, die komplette Datei
`supabase/2026-12-03-schema.sql` erneut auszuführen; ein Test stellt sicher, dass beide Wege zum selben Ergebnis
führen. Alle Skripte sind mehrfach ausführbar: Daten, Personen und Links bleiben erhalten, es kommen nur neue Spalten,
Indizes und Funktionen dazu. Die Reihenfolge ist egal: Die App liest den Stand der Datenbank (`schema` im Gesamtstand)
und blendet neue Funktionen erst ein, wenn die Datenbank sie kennt. Steht das Update noch aus, zeigt ⚙ Einstellungen
ganz unten einen Hinweis.

Bei einer künftigen Schema-Änderung: Schema-Datei anpassen, `'schema'` in `app_state` hochzählen und ein neues
`supabase/<datum>-update-standN.sql` mit genau den Änderungen danebenlegen (der Test wendet alle Update-Skripte der
Reihe nach auf Stand 1 an und vergleicht mit dem vollen Schema).

**Stand 2 (2026-12-05, App 1.1.0, `supabase/2026-12-05-update-stand2.sql`):** Anleitung je Bauteil (Spalte `items.instructions`, Funktion
`api_save_instructions`) und Sperre gegen doppelte Bauteile (Index `items_room_name_once`). Beim ersten Lauf führt das
Skript vorhandene Duplikate zusammen: Je Raum und Name bleibt der älteste aktive Eintrag, die Erledigungen der Kopien
wandern zu ihm, die Kopien werden gelöscht. Archivierte Bauteile bleiben unberührt. Vorher ansehen, was betroffen ist:
```sql
select r.name as raum, i.name as bauteil, i.id, i.created_at at time zone 'Europe/Berlin' as angelegt
from public.items i join public.rooms r on r.id = i.room_id
where not i.archived and (i.room_id, lower(i.name)) in
  (select room_id, lower(name) from public.items where not archived group by 1, 2 having count(*) > 1)
order by 1, 2, 3;
```

**Stand 3 (2026-12-05, App 1.2.0, `supabase/2026-12-05-update-stand3.sql`):** Haushalte (Tabelle `households`,
`rooms.household_id`), Aufenthalt je Eintrag (`absences.household_id`, leer = unterwegs), festgeschriebene Wochen je
Haushalt, Funktionen `api_save_household` und `api_copy_item`. Der bisherige Bestand wird zum Standard-Haushalt
„München“. Setzt Stand 2 voraus; fehlt er, bricht das Skript mit einem Hinweis ab und ändert nichts.

### Wenn Supabase das Projekt pausiert hat
Die App zeigt dann „Keine Verbindung“ oder lädt endlos. Supabase-Dashboard → Projekt → gelber Hinweis „Project is
paused“ → **Restore project** (dauert ein paar Minuten, Daten bleiben erhalten). Danach im Repo unter „Actions“
prüfen, ob „Supabase wachhalten“ noch aktiv ist (siehe Schritt 4).

## Bedienung in Kürze

- **Diese Woche:** Zeitraum, wer dran ist (oder „Plan ruht“), fällige Bauteile nach Raum, Liegengebliebenes zuerst mit
  „offen seit“. Haken = heute erledigt durch mich. Tipp auf die Zeile: anderes Datum/andere Person, verschieben,
  letzte Erledigung ändern, rückgängig, Bauteil bearbeiten. Darunter „Diese Woche erledigt“ (Tipp = ändern).
- **Fairness:** Hat die zuständige Person das Bauteil auch beim letzten Mal erledigt und ist nächste Woche die andere
  dran, erscheint der Hinweis mit „Auf nächste Woche schieben“. Kein Zwang; mehrfaches Verschieben wird nur angezeigt.
- **Kommende Woche:** wer dran ist, was fällig wird, plus Verschobenes („Doch diese Woche“ holt es zurück).
- **Bauteile:** alles nach Raum mit Turnus, Status, zuletzt, nächste Fälligkeit. Anlegen, bearbeiten, archivieren,
  Räume anlegen/umbenennen. Turnus-Schnellwahl: 3 Tage, 1/2/4 Wochen, 3/6 Monate, 1 Jahr oder frei.
- **Anleitung:** Je Bauteil lässt sich eintragen, wie die Arbeit zu tun ist (Tipp auf die Zeile → „Anleitung
  hinzufügen“). Ist eine eingetragen, steht in jeder Liste der Knopf „Anleitung“ direkt in der Zeile; er öffnet das
  Fenster zum Lesen, „Bearbeiten“ ändert den Text, leer speichern entfernt ihn. Beide sehen und ändern denselben Text.
- **Bauteil kopieren:** Tipp auf die Zeile → „In anderen Raum kopieren“. Kopiert werden Name, Turnus und Anleitung,
  keine Erledigungen (die Kopie gilt als noch nie erledigt). Das Ziel kann auch ein Raum in einem anderen Haushalt
  sein; vorgeschlagen wird der gleichnamige Raum dort. Räume, in denen es das Bauteil schon gibt, sind gesperrt.
- **Haushalte:** Unter ⚙ Einstellungen → „Haushalt anlegen“ entsteht ein weiterer Haushalt (z. B. Alcaufar). Er
  startet leer und hat eigene Räume, Bauteile und Erledigungen. Ab zwei Haushalten erscheint oben ein Umschalter.
  Die App öffnet mit dem Haushalt, in dem man laut Aufenthalt diese Woche ist; eine Wahl von Hand gilt bis Tagesende.
- **Aufenthalt:** Ohne Eintrag ist man im Standard-Haushalt (München). Wer woanders ist, trägt unter ⚙ Einstellungen
  den Aufenthalt ein (Person oder „Beide“, wo, von, bis). „Unterwegs“ heißt: nirgends zuständig.
- **⚙ Einstellungen:** Aufenthalte und Abwesenheiten (für beide), Haushalte, Personen und Einladungslinks,
  Startmontag und Startperson.

## Regeln (so rechnet die App)

- Fälligkeit = letzte Erledigung + Turnus (Kalendermonate: 31.01. + 1 Monat = letzter Februartag). Ohne Erledigung
  sofort fällig. Ohne Turnus nicht eingeplant („Turnus fehlt“).
- Fällig = Fälligkeit spätestens am Sonntag der laufenden Woche; sonst erledigt. Liegengebliebenes bleibt fällig.
- Zuständigkeit wechselt jeden Montag ab Startmontag/Startperson, nicht über Kalenderwochen (2026 hat KW 53).
- Der Ort entscheidet (`dutyPlan` in `logic.js`): Eine Woche zählt für den Haushalt, in dem man an mindestens 4 der
  7 Tage ist; ohne Eintrag ist das der Standard-Haushalt. Wer in einer Woche allein in einem Haushalt ist, ist dort
  zuständig. Sind beide im selben Haushalt, wechseln sie: Dran ist, wessen letzte Zuständigkeit am längsten
  zurückliegt. Ist niemand dort (oder sind alle unterwegs), ruht der Plan dieses Haushalts; die Fristen laufen weiter.
- Es gibt einen einzigen Wechsel über alle Haushalte: Nach gemeinsamen Wochen in Alcaufar geht es in München dort
  weiter, wo der Wechsel steht. Wochen, in denen jeder für sich in einem anderen Haushalt zuständig ist, zählen für
  den Wechsel nicht mit. Übernimmt jemand allein, weil die andere Person unterwegs ist, ist danach die andere dran.
- Überlappen sich Einträge einer Person, gilt für einen Tag der Eintrag mit dem späteren Beginn.
- Abgeschlossene Wochen werden je Haushalt festgeschrieben (`week_assignments`); spätere Einträge ändern nur laufende
  und künftige Wochen. Ein neuer Startmontag setzt die Festschreibung ab diesem Datum zurück.
- Erledigungen sind ein Protokoll; Rückgängig löscht die letzte, dann gilt die vorherige. Erledigen hebt eine
  Verschiebung auf. Kein Erledigt-Datum in der Zukunft.
- Nichts entsteht doppelt: Ein Bauteilname ist je Raum nur einmal aktiv möglich (Groß-/Kleinschreibung egal,
  archivierte zählen nicht, derselbe Name in einem anderen Raum ist erlaubt). Dieselbe Erledigung (Bauteil, Person,
  Tag) wird nur einmal eingetragen. Während eine Aktion läuft, sind weitere Tipps gesperrt („Speichert …“).

## Annahmen (Stand 2026-12-03; offen sind noch A5, A7, A8)

- **A1** (bestätigt) Übergreifende Bauteile (Fenster, Böden, Türen …) gelten einmal für „Ganze Wohnung“, nicht je Raum.
- **A2** (bestätigt, angepasst) Im Wohnzimmer gibt es keine Vorhänge: „Vorhänge waschen“ nur Schlafzimmer, „Polster
  saugen“ nur Wohnen, zusätzlich „Matratze und Rahmen saugen“ im Schlafzimmer.
- **A3** (bestätigt, angepasst) Die Startdaten haben sinnvolle Start-Turnusse (Tabelle unten); Kai passt sie in der
  App an.
- **A4** (bestätigt) Nach einer Abwesenheit ist die zurückgekehrte Person als Nächste dran.
- **A5** Eine Woche zählt ab vier fehlenden Tagen als abwesend.
- **A6** (bestätigt) Sind beide weg, laufen die Fristen weiter.
- **A7** Erledigungen als Protokoll, sichtbar nur die letzte.
- **A8** Das Repo ist öffentlich (GitHub Free).

Weitere Annahmen aus der Umsetzung:

- **A16** (bestätigt) Startmontag = Montag der laufenden Woche beim ersten SQL-Lauf, Startperson Kai.
- **A17** (bestätigt) Neues Repo `hausputz`, App-URL `https://signbotsgitti.github.io/hausputz/`.

- **A9** (bestätigt) Die Zuständigkeit wird allgemein für N aktive Personen berechnet: dran ist die anwesende Person, deren letzte
  Zuständigkeit am längsten zurückliegt. Für zwei Personen ergibt das genau die Regel aus dem Auftrag.
- **A10** (bestätigt) „Offen seit“ zeigt das ursprüngliche Fälligkeitsdatum.
- **A11** (bestätigt) Verschieben ist nur für Bauteile möglich, die diese Woche fällig sind; „verschoben bis“ = nächster Montag.
  Der Zähler „n× verschoben“ bleibt auch nach dem Erledigen als Hinweis erhalten.
- **A12** (bestätigt) Die App rechnet mit dem Gerätedatum in Europe/Berlin; die Datenbank prüft nur „nicht in der Zukunft“.
- **A13** (bestätigt) Deaktivierte Personen werden nicht mehr eingeplant; ihre Erledigungen bleiben sichtbar. Sich selbst kann man
  nicht deaktivieren.
- **A14** (bestätigt) Abgeschlossene Wochen schreibt die App beim Laden fest (Funktion `api_freeze_weeks`); beide Geräte kommen
  zum selben Ergebnis, bereits festgeschriebene Wochen werden nie überschrieben.
- **A15** (bestätigt) Schriften (Limelight, Josefin Sans) kommen von Google Fonts und werden vom Service Worker gecacht; ohne Netz
  beim allerersten Start greifen Systemschriften.

## Änderungen

- **1.2.3 (2026-12-19):** Icon-Dateien heißen jetzt nach ihrer Fassung (`icon-v2.svg`, `icon-v2-192.png`,
  `icon-v2-512.png`, `icon-v2-512-maskable.png`, `apple-touch-icon-v2.png`); die alten Namen gibt es nicht mehr. Anlass:
  Auf Christinas iPhone erschien nach Löschen und neu Hinzufügen weiter das alte Icon. Das iPhone hält Icons unter
  bekanntem Namen im Zwischenspeicher fest; 1.2.2 hatte nur dem Apple-Touch-Icon einen Zusatz (`?v=2`) gegeben, die
  Icons im Manifest liefen noch unter den alten Namen. Die Bilder sind unverändert. **Bei jedem neuen Icon neue
  Dateinamen vergeben** (Ablauf oben in `scripts/make-icons.mjs`); `test/manifest.test.mjs` meldet vergessene Verweise
  und übrig gebliebene alte Dateien.

- **1.2.2 (2026-12-19):** Neues App-Icon: goldene Sprühflasche mit Glanzstern auf dem Etikett, dunkler Grund, statt des
  Buchstabens H (SVG in `public/icons/`; die PNGs entstehen daraus mit `npm run icons`). Das maskierbare Icon zeigt
  das Motiv auf 86 % verkleinert, damit Android es nicht anschneidet; das Apple-Touch-Icon bleibt vollflächig. Die
  Verweise im Seitenkopf trugen `?v=2`, damit kein altes Bild aus dem Zwischenspeicher kommt (reichte nicht, ab 1.2.3
  durch neue Dateinamen ersetzt). **Auf dem iPhone ändert sich das Symbol auf dem Home-Bildschirm nie von selbst:** in der App
  ⚙ → „Meinen Link teilen“ → „Kopieren“, den Link in Safari einfügen und öffnen, wie in Schritt 6 neu zum
  Home-Bildschirm hinzufügen und erst danach das alte Symbol löschen.

- **1.2.1 (2026-12-05):** Die App übernimmt neue Versionen von selbst. Bisher startete sie nach einer
  Veröffentlichung oft mit dem alten Stand: Das iPhone setzt eine installierte App nur fort, statt sie neu zu laden,
  und GitHub Pages lässt den Browser Dateien bis zu 10 Minuten weiterverwenden. Jetzt fragt die App beim Start und
  bei jeder Rückkehr `version.json` ab und lädt sich bei einer Abweichung neu (nicht, solange ein Fenster offen ist
  oder gespeichert wird; je Version höchstens einmal in 10 Minuten). Der Service Worker fragt App-Dateien bei jedem
  Laden beim Server nach (`cache: "no-cache"`). „neu laden“ in den Einstellungen holt auch eine neue Version.
  **Bei jeder Veröffentlichung** die Version an vier Stellen hochzählen: `package.json` (und `package-lock.json`),
  `public/app.js`, `public/sw.js`, `public/version.json`; `test/version.test.mjs` prüft, dass sie übereinstimmen.

- **1.2.0 (2026-12-05):** Mehrere Haushalte (z. B. München und Alcaufar) mit eigenem Bestand und einem gemeinsamen
  Wochenwechsel; zuständig ist, wer laut Aufenthalt da ist. Bauteil in einen anderen Raum kopieren, auch in einen
  anderen Haushalt. Braucht Datenbank-Stand 3; bis dahin läuft die App wie bisher und blendet beides aus.

- **1.1.1 (2026-12-05):** SVG-Icon aus `manifest.webmanifest` entfernt (nur noch PNG). Ein SVG im Manifest führt
  auf iOS 16.4 bis 18 dazu, dass „Zum Home-Bildschirm“ gar kein Icon übernimmt und einen Buchstaben-Kasten anlegt
  (WebKit-Fehler 256429). Als Favicon im Seitenkopf bleibt das SVG erhalten. `test/manifest.test.mjs` prüft das.

- **1.1.0 (2026-12-05):** Anleitung je Bauteil. Behoben: doppelte Bauteile. Ursache war, dass „Speichern“ während
  einer laufenden Anfrage nicht gesperrt war und die Datenbank gleiche Namen beliebig oft annahm; jedes weitere
  Tippen (oder Enter plus Tipp) legte bei langsamer Verbindung ein weiteres Bauteil an, ebenso ein erneuter Versuch,
  wenn nur die Antwort verloren ging. Meldungen waren zudem hinter dem offenen Fenster verborgen. Jetzt: Sperre
  während des Speicherns, Meldungen im offenen Fenster, Zeitlimit von 20 s für hängende Anfragen und die Sperre in der
  Datenbank selbst. Braucht Datenbank-Stand 2 (siehe „Datenbank aktualisieren“).

## Startdaten

| Raum | Bauteil | Start-Turnus |
|---|---|---|
| Ganze Wohnung | Staubwischen · Böden saugen | 1 Woche |
| Ganze Wohnung | Böden wischen | 2 Wochen |
| Ganze Wohnung | Fensterbänke und Fensterrahmen · Fronten reinigen · Türen und Türgriffe · Lichtschalter · Spinnweben an der Decke | 4 Wochen |
| Ganze Wohnung | Fenster · Sockelleisten · Heizkörper · Lampen | 3 Monate |
| Wohnen | Polster saugen | 4 Wochen |
| Schlafzimmer | Matratze und Rahmen saugen | 3 Monate |
| Schlafzimmer | Vorhänge waschen | 6 Monate |
| Badezimmer | Abflüsse reinigen | 4 Wochen |
| WC | Spiegel | 1 Woche |
| Küche | Müll runterbringen | 3 Tage |
| Küche | Mülleimer | 2 Wochen |
| Küche | Kühlschrank innen | 4 Wochen |
| Küche | Schränke innen | 6 Monate |
| Balkon | Möbel reinigen | 4 Wochen |
| Balkon | Boden überarbeiten | 3 Monate |

Diele, Büro und Flur haben noch keine eigenen Bauteile.

## Struktur

```
public/                 PWA (index.html, app.js, styles.css, sw.js, manifest, icons)
public/config.js        Project URL + Publishable Key (öffentlich)
public/lib/logic.js     Rechenlogik (rein, getestet)
public/version.json     aktuelle Version; die App vergleicht sie mit ihrer eigenen und lädt sich bei Abweichung neu
supabase/2026-12-03-schema.sql   Schema, RLS, API-Funktionen, Startdaten (im Supabase SQL-Editor ausführen)
supabase/2026-12-05-update-stand2.sql   Update einer bestehenden Datenbank von Stand 1 auf Stand 2
supabase/2026-12-05-update-stand3.sql   Update von Stand 2 auf Stand 3 (Haushalte, Bauteil kopieren)
scripts/dev-server.mjs  lokaler Server (statisch + RPC auf PGlite)
scripts/make-icons.mjs  PNG-Icons aus icons/icon-<Fassung>.svg (Playwright/Chromium nötig; PNGs liegen im Repo).
                        Neues Icon = neue Fassung im Dateinamen, Ablauf steht oben im Skript
test/                   node:test (Logik: 13 Pflichtfälle + Zusatz, SQL-API, Update von Stand 1 auf den aktuellen Stand)
test/fixtures/          Schema im Stand 1 (03.12.2026), nur für den Update-Test
.github/workflows/      pages.yml (Tests + Deployment), keepalive.yml (Supabase wachhalten)
```

## API (RPC, erster Parameter immer `p_token`)

| Funktion | Parameter | Zweck |
|---|---|---|
| `api_state` | – | Gesamtstand: `schema` (Stand der Datenbank), Personen, Haushalte, Räume (mit `household_id`), Bauteile (mit `instructions`), Erledigungen, Aufenthalte/Abwesenheiten (mit `household_id`), Einstellungen, festgeschriebene Wochen (`frozen_all` je Haushalt; `frozen` = Standard-Haushalt für ältere App-Versionen) |
| `api_complete` | `p_item_id`, `p_done_on?`, `p_person_id?` | erledigt (Standard: heute, ich); hebt Verschiebung auf; dieselbe Erledigung entsteht nur einmal |
| `api_edit_completion` | `p_id`, `p_done_on`, `p_person_id` | Erledigung ändern |
| `api_undo_completion` | `p_item_id` | letzte Erledigung löschen |
| `api_postpone` | `p_item_id`, `p_until` (Montag oder null) | verschieben / zurücknehmen |
| `api_save_item` | `p_id?`, `p_name`, `p_room_id`, `p_turnus_n?`, `p_turnus_unit?`, `p_archived?`, `p_last_done_on?`, `p_last_person_id?` | Bauteil anlegen/ändern/archivieren; PT409, wenn es den Namen im Raum schon aktiv gibt |
| `api_save_instructions` | `p_item_id`, `p_text` (bis 4000 Zeichen, leer = entfernen) | Anleitung zum Bauteil |
| `api_copy_item` | `p_item_id`, `p_room_id` | Bauteil in einen anderen Raum kopieren (Name, Turnus, Anleitung); PT409, wenn es dort schon eines mit dem Namen gibt |
| `api_save_room` | `p_id?`, `p_name`, `p_household_id?` | Raum anlegen (im Haushalt, sonst Standard-Haushalt) oder umbenennen; Name je Haushalt eindeutig |
| `api_save_household` | `p_id?`, `p_name` | Haushalt anlegen (leer, mit Eintrag „Ganzes Haus“) oder umbenennen |
| `api_save_absence` / `api_delete_absence` | `p_id?`, `p_person_id` (leer beim Anlegen = alle Aktiven), `p_from`, `p_to`, `p_household_id?` (leer = unterwegs) / `p_id` | Aufenthalt bzw. Abwesenheit |
| `api_invite` | `p_name` | Person anlegen, Token zurück |
| `api_person_action` | `p_id`, `p_action` regenerate/deactivate/activate/rename, `p_name?` | Personen verwalten |
| `api_save_settings` | `p_start_monday`, `p_start_person_id` | Wochenwechsel |
| `api_freeze_weeks` | `p_weeks` JSON (je Eintrag `week_start`, `person_id`, `household_id?`) | abgeschlossene Wochen je Haushalt festschreiben |
| `api_ping` | (kein Token) | Wachhalten |

Fehlercodes: PT400 Eingabe, PT401 Link ungültig, PT403 deaktiviert, PT404 unbekannt, PT409 Konflikt.
