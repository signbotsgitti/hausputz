// Service Worker: App-Shell offline verfügbar; den letzten Datenstand hält die App selbst in localStorage.
const VERSION = "hausputz-v1.2.3";
const BASE = self.registration.scope; // z. B. https://user.github.io/hausputz/
const SHELL = ["", "index.html", "app.js", "styles.css", "config.js", "lib/logic.js", "manifest.webmanifest",
  "icons/icon-v2.svg", "icons/icon-v2-192.png", "icons/icon-v2-512.png", "icons/apple-touch-icon-v2.png"].map((p) => new URL(p, BASE).href);
const FONT_HOSTS = ["fonts.googleapis.com", "fonts.gstatic.com"];

self.addEventListener("install", (e) => {
  // no-cache: beim Server nachfragen statt den Zwischenspeicher des Browsers zu nehmen (siehe fetch unten)
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: "no-cache" })))).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET") return;
  const isShell = url.href.startsWith(BASE);
  const isFont = FONT_HOSTS.includes(url.hostname);
  if (!isShell && !isFont) return; // Supabase nie cachen
  if (isShell && url.pathname.endsWith("/version.json")) return; // Versionsprüfung der App: immer direkt vom Server
  // App-Dateien bei jedem Laden beim Server nachfragen ("no-cache" = mit Rückfrage; Unverändertes kommt als kurzes
  // "304" zurück). Sonst verwendet der Browser Dateien bis zu 10 Minuten weiter (Vorgabe von GitHub Pages), und
  // nach einem Update startet die App zunächst mit dem alten oder einem gemischten Stand.
  const request = isShell ? new Request(e.request, { cache: "no-cache" }) : e.request;
  e.respondWith(
    fetch(request).then((res) => {
      if (res.ok || res.type === "opaque") { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(e.request, copy)); }
      return res;
    }).catch(() => caches.match(e.request, { ignoreSearch: isShell }).then((hit) => hit || (isShell ? caches.match(new URL("index.html", BASE).href) : Response.error())))
  );
});
