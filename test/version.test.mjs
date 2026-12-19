import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

// Die App vergleicht ihre eigene Version mit public/version.json auf dem Server und lädt sich bei einer Abweichung
// neu. Stimmen die Angaben nach einer Veröffentlichung nicht überein, würde sie immer wieder eine neue Version
// vermuten. Deshalb müssen alle vier Stellen dieselbe Version nennen.
test("Version: package.json, app.js, sw.js und version.json stimmen überein", () => {
  const pkg = JSON.parse(read("package.json")).version;
  assert.match(pkg, /^\d+\.\d+\.\d+$/);
  assert.equal(read("public/app.js").match(/^const VERSION = "([^"]+)";/m)?.[1], pkg, "public/app.js");
  assert.equal(read("public/sw.js").match(/^const VERSION = "hausputz-v([^"]+)";/m)?.[1], pkg, "public/sw.js");
  assert.equal(JSON.parse(read("public/version.json")).version, pkg, "public/version.json");
  assert.equal(JSON.parse(read("package-lock.json")).version, pkg, "package-lock.json");
});

test("Service Worker fragt App-Dateien immer beim Server nach und lässt version.json durch", () => {
  const sw = read("public/sw.js");
  assert.match(sw, /new Request\(e\.request, \{ cache: "no-cache" \}\)/);
  assert.match(sw, /version\.json"\)\) return;/);
});
