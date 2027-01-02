// Minimal service worker: caches the application shell so the field interface opens quickly on poor connections.
// API calls are never cached and no offline submission queue exists (documented limitation).
const CACHE = "bcmrv-shell-v7";
const SHELL = [
  "./",
  "index.html",
  "css/app.css",
  "js/config.js",
  "js/app.js",
  "js/util.js",
  "js/ui.js",
  "js/api.js",
  "icon.svg",
  "manifest.webmanifest",
];
self.addEventListener("install", (e) =>
  e.waitUntil(
    caches
      .open(CACHE)
      .then((c) => c.addAll(SHELL))
      .then(() => self.skipWaiting())
  )
);
self.addEventListener("activate", (e) =>
  e.waitUntil(
    caches
      .keys()
      .then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  )
);
self.addEventListener("fetch", (e) => {
  const u = new URL(e.request.url);
  if (
    e.request.method !== "GET" ||
    u.origin !== location.origin ||
    u.pathname.startsWith("/api/") ||
    u.pathname === "/health" ||
    u.pathname === "/metrics"
  )
    return;
  e.respondWith(
    fetch(e.request)
      .then((r) => {
        if (r.ok && r.type === "basic") {
          const copy = r.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
        }
        return r;
      })
      .catch(() => caches.match(e.request))
  );
});
