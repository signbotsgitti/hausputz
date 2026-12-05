// Service Worker: App-Shell offline verfügbar; den letzten Datenstand hält die App selbst in localStorage.
const VERSION = "hausputz-v1.2.0";
const BASE = self.registration.scope; // z. B. https://user.github.io/hausputz/
const SHELL = ["", "index.html", "app.js", "styles.css", "config.js", "lib/logic.js", "manifest.webmanifest",
  "icons/icon.svg", "icons/icon-192.png", "icons/icon-512.png", "icons/apple-touch-icon.png"].map((p) => new URL(p, BASE).href);
const FONT_HOSTS = ["fonts.googleapis.com", "fonts.gstatic.com"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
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
  e.respondWith(
    fetch(e.request).then((res) => {
      if (res.ok || res.type === "opaque") { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(e.request, copy)); }
      return res;
    }).catch(() => caches.match(e.request, { ignoreSearch: isShell }).then((hit) => hit || (isShell ? caches.match(new URL("index.html", BASE).href) : Response.error())))
  );
});
