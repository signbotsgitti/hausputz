import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync, readdirSync } from "node:fs";

const pub = (p) => new URL(`../public/${p.replace(/^\.\//, "")}`, import.meta.url);

// Hintergrund: Ein SVG-Icon im Manifest führt auf iOS 16.4 bis 18 dazu, dass "Zum Home-Bildschirm" kein Icon
// übernimmt und einen Kasten mit Buchstaben anlegt (https://bugs.webkit.org/show_bug.cgi?id=256429).
test("Manifest: nur PNG-Icons, alle Dateien vorhanden", () => {
  const m = JSON.parse(readFileSync(pub("manifest.webmanifest"), "utf8"));
  for (const i of m.icons) {
    assert.equal(i.type, "image/png", `${i.src}: nur PNG im Manifest`);
    assert.match(i.src, /\.png$/);
    assert.ok(existsSync(pub(i.src)), `${i.src} fehlt`);
  }
  for (const size of ["192x192", "512x512"]) assert.ok(m.icons.some((i) => i.sizes === size && i.purpose === "any"), `Icon ${size} fehlt`);
});

test("Apple-Touch-Icon: vorhandenes PNG, 180 x 180, ohne Transparenz", () => {
  const html = readFileSync(pub("index.html"), "utf8");
  const link = html.match(/<link rel="apple-touch-icon"[^>]*href="([^"]+)"/)?.[1] ?? "";
  assert.match(link, /\.png(\?v=\d+)?$/);
  const href = link.replace(/\?.*$/, ""); // Versionszusatz (?v=2) gehört nicht zum Dateinamen
  const png = readFileSync(pub(href));
  assert.equal(png.subarray(1, 4).toString("latin1"), "PNG");
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [180, 180]);
  assert.equal(png[25], 2, "Farbtyp RGB ohne Alphakanal (iOS füllt Transparenz schwarz)");
});

test("Zur Laufzeit erzeugtes Manifest (app.js) nennt nur vorhandene PNG-Icons", () => {
  const app = readFileSync(pub("app.js"), "utf8");
  const srcs = [...app.matchAll(/src: `\$\{base\}([^`]+)`/g)].map((m) => m[1]);
  assert.ok(srcs.length >= 2, "Icons im Laufzeit-Manifest nicht gefunden");
  for (const s of srcs) { assert.match(s, /\.png$/); assert.ok(existsSync(pub(s)), `${s} fehlt`); }
});

// Hintergrund: Das iPhone behält ein Icon unter bekanntem Namen im Zwischenspeicher, auch nach Löschen und neu
// Hinzufügen der App. Darum trägt jede Icon-Datei ihre Fassung im Namen (REV in scripts/make-icons.mjs), und ein
// neues Icon bekommt neue Namen. Dieser Test meldet vergessene Verweise und übrig gebliebene alte Dateien.
test("Icon-Dateien: alle Verweise tragen die aktuelle Fassung, jede Datei wird verwendet, jeder Verweis existiert", () => {
  const rev = readFileSync(new URL("../scripts/make-icons.mjs", import.meta.url), "utf8").match(/^const REV = "([^"]+)"/m)?.[1];
  assert.ok(rev, "REV in scripts/make-icons.mjs nicht gefunden");
  const sources = {
    "index.html": /href="\.\/icons\/([^"?]+)(\?[^"]*)?"/g,
    "manifest.webmanifest": /"\.\/icons\/([^"?]+)"/g,
    "app.js": /\$\{base\}icons\/([^`?]+)`/g,
    "sw.js": /"icons\/([^"?]+)"/g,
  };
  const used = new Set();
  for (const [file, re] of Object.entries(sources)) {
    const found = [...readFileSync(pub(file), "utf8").matchAll(re)];
    assert.ok(found.length > 0, `${file}: keine Icon-Verweise gefunden`);
    for (const m of found) {
      assert.equal(m[2] ?? "", "", `${file}: ${m[1]} ohne ?-Zusatz verweisen; neue Fassung = neuer Dateiname`);
      assert.ok(m[1].includes(`-${rev}`), `${file}: ${m[1]} trägt nicht die Fassung ${rev}`);
      assert.ok(existsSync(pub(`icons/${m[1]}`)), `${file}: icons/${m[1]} fehlt`);
      used.add(m[1]);
    }
  }
  const files = readdirSync(pub("icons"));
  for (const f of files) assert.ok(used.has(f), `icons/${f} wird nirgends verwendet (alte Fassung löschen)`);
  assert.equal(files.length, 5, "erwartet: SVG, 192, 512, 512 maskierbar, Apple-Touch-Icon");
});
