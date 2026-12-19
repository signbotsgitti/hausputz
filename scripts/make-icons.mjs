// Erzeugt die PNG-Icons aus public/icons/icon-<Fassung>.svg mit dem installierten Chromium (Playwright).
// Nur nötig, wenn das SVG geändert wird; die PNGs liegen im Repo.
// Neues Icon: SVG unter neuer Fassung ablegen (z. B. icon-v3.svg), REV unten anpassen, `npm run icons`, alte Dateien
// löschen und die Verweise in index.html, manifest.webmanifest, app.js und sw.js umstellen. test/manifest.test.mjs
// meldet jeden vergessenen Verweis und jede übrig gebliebene Datei.
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";

// Playwright darf global oder im Projekt installiert sein (npm i -D playwright); Chromium muss vorhanden sein.
const require = createRequire(import.meta.url);
const { chromium } = (() => { try { return require("playwright"); } catch { return require("/opt/node-tools/node_modules/playwright"); } })();

const REV = "v2"; // Fassung des Icons, steht in jedem Dateinamen
const svg = readFileSync(new URL(`../public/icons/icon-${REV}.svg`, import.meta.url), "utf8");
const browser = await chromium.launch();
const page = await browser.newPage();
// Ersetzt genau eine Stelle im SVG und bricht ab, wenn sie fehlt (sonst entstünden unbemerkt falsche Icons).
function swap(text, from, to) {
  if (!text.includes(from)) throw new Error(`icon-${REV}.svg: Stelle ${from} nicht gefunden`);
  return text.replace(from, to);
}
// full:   ohne abgerundete Ecken, vollflächig. Das iPhone und Android schneiden die Form selbst zu.
// shrink: Motiv auf 86 % verkleinert. Android darf maskierbare Icons bis auf einen Kreis von 80 % der Breite
//         beschneiden; das Motiv reicht unverkleinert bis etwa 92 % und würde dort angeschnitten.
async function render(size, { full = false, shrink = false, file }) {
  let inner = full ? swap(svg, 'rx="96"', 'rx="0"') : svg;
  if (shrink) inner = swap(inner, '<g id="motiv">', '<g id="motiv" transform="translate(256 256) scale(.86) translate(-256 -256)">');
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(`<html><body style="margin:0;background:transparent">${inner.replace("<svg ", `<svg width="${size}" height="${size}" `)}</body></html>`);
  const buf = await page.screenshot({ omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } });
  writeFileSync(new URL(`../public/icons/${file}`, import.meta.url), buf);
  console.log("Icon:", file);
}
await render(192, { file: `icon-${REV}-192.png` });
await render(512, { file: `icon-${REV}-512.png` });
await render(512, { full: true, shrink: true, file: `icon-${REV}-512-maskable.png` });
await render(180, { full: true, file: `apple-touch-icon-${REV}.png` });
await browser.close();
