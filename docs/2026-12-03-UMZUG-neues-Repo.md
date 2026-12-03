# Umzug: Hausputz in ein eigenes GitHub-Repo

Stand: 2026-12-03. Ausgangslage: Der Ordner `hausputz/` liegt im Repo `signbotsgitti/Schwimmgrueppchen` auf dem
Branch `claude/stoic-archimedes-gfvgi7`. Ziel: eigenes, öffentliches Repo `signbotsgitti/hausputz`,
App-URL `https://signbotsgitti.github.io/hausputz/`.

## 1. Neues Repo auf GitHub anlegen (Browser)
1. https://github.com/new
2. Repository name: `hausputz`, Visibility: **Public** (GitHub Free braucht das für Pages).
3. **Nichts** ankreuzen (kein README, keine .gitignore, keine Lizenz), „Create repository“.

## 2. Dateien übernehmen

### Weg A: PowerShell (empfohlen, 2 Minuten)
Voraussetzung: Git ist installiert (`git --version`). Ordner `C:\Temp` ist nur Beispiel.

```powershell
cd C:\Temp
git clone --branch claude/stoic-archimedes-gfvgi7 --depth 1 https://github.com/signbotsgitti/Schwimmgrueppchen.git quelle
Copy-Item -Recurse quelle\hausputz hausputz
cd hausputz
Remove-Item -Recurse -Force node_modules -ErrorAction SilentlyContinue
git init -b main
git add -A
git commit -m "Hausputz: Putzplan-PWA"
git remote add origin https://github.com/signbotsgitti/hausputz.git
git push -u origin main
```

Kontrolle auf GitHub: Im neuen Repo müssen zu sehen sein: `public/`, `supabase/`, `test/`, `scripts/`,
`.github/workflows/` (pages.yml, keepalive.yml), `README.md`, `package.json`, `package-lock.json`.

### Weg B: nur Browser (ohne Git)
1. Im Repo Schwimmgrueppchen den Branch `claude/stoic-archimedes-gfvgi7` wählen → „Code“ → „Download ZIP“.
2. ZIP entpacken, in den Unterordner `hausputz` gehen. Im Explorer „Ausgeblendete Elemente“ einschalten, damit der
   Ordner `.github` sichtbar ist. Falls vorhanden: `node_modules` löschen.
3. Neues Repo → „Add file“ → „Upload files“ → **alle** Dateien und Ordner aus `hausputz` hineinziehen (auch `.github`).
   Commit auf `main`.
4. Prüfen, ob `.github/workflows/pages.yml` angekommen ist. Falls nicht: „Add file“ → „Create new file“, Pfad
   `.github/workflows/pages.yml` eingeben und den Inhalt aus der Quelle einfügen; dasselbe für `keepalive.yml`.

## 3. Inbetriebnahme
Jetzt gilt die README des neuen Repos, Abschnitt „Übergabe: Schritt für Schritt“:
1. Supabase-Projekt anlegen, `supabase/2026-12-03-schema.sql` ausführen
2. `public/config.js` mit Project URL und Publishable Key füllen (direkt auf GitHub bearbeitbar)
3. Settings → Pages → Source „GitHub Actions“; der erste Push deployt automatisch
4. Secrets `SUPABASE_URL` und `SUPABASE_ANON_KEY` anlegen, Workflow „Supabase wachhalten“ einmal von Hand starten
5. Kais Token per SQL holen, Link öffnen, Christina in der App einladen
6. Auf dem iPhone „Zum Home-Bildschirm“ und die Anmeldung prüfen

## 4. Aufräumen im Repo Schwimmgrueppchen
Der Branch `claude/stoic-archimedes-gfvgi7` wird dort nicht mehr gebraucht und sollte **nicht** nach `main`
gemerged werden (sonst landet der Putzplan im Schwimm-Repo). Löschen: Schwimmgrueppchen → „Branches“ → Papierkorb
beim Branch. Lokal: `Remove-Item -Recurse -Force C:\Temp\quelle`.
