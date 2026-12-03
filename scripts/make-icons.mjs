// Erzeugt die PNG-Icons aus public/icons/icon.svg mit dem installierten Chromium (Playwright).
// Nur nötig, wenn das SVG geändert wird; die PNGs liegen im Repo.
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";

// Playwright darf global oder im Projekt installiert sein (npm i -D playwright); Chromium muss vorhanden sein.
const require = createRequire(import.meta.url);
const { chromium } = (() => { try { return require("playwright"); } catch { return require("/opt/node-tools/node_modules/playwright"); } })();

const svg = readFileSync(new URL("../public/icons/icon.svg", import.meta.url), "utf8");
const browser = await chromium.launch();
const page = await browser.newPage();
async function render(size, { maskable = false, file }) {
  const inner = maskable ? svg.replace('rx="96"', 'rx="0"') : svg;
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(`<html><body style="margin:0;background:transparent">${inner.replace("<svg ", `<svg width="${size}" height="${size}" `)}</body></html>`);
  const buf = await page.screenshot({ omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } });
  writeFileSync(new URL(`../public/icons/${file}`, import.meta.url), buf);
  console.log("Icon:", file);
}
await render(192, { file: "icon-192.png" });
await render(512, { file: "icon-512.png" });
await render(512, { maskable: true, file: "icon-512-maskable.png" });
await render(180, { maskable: true, file: "apple-touch-icon.png" });
await browser.close();
