const prefix = "jinshil.watchlist.shell:" + new URL(self.registration.scope).pathname + ":";
const cacheName = prefix + "drive-v1";
const paths = ["./", "./index.html", "./styles.css", "./privacy.html", "./google-config.json",
  "./js/app.js", "./js/dates.js", "./js/market.js", "./js/yahoo.js", "./js/watchlist-file.js",
  "./js/workspace.js", "./js/storage.js", "./js/sync.js", "./js/google-drive.js"];
const urls = new Set(paths.map(path => new URL(path, self.registration.scope).href));
const config = new URL("./google-config.json", self.registration.scope).href;

self.addEventListener("install", event => {
  event.waitUntil((async () => {
    const cache = await caches.open(cacheName);
    await cache.addAll([...urls].map(url => new Request(url, { cache: "reload" })));
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith(prefix) && key !== cacheName) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", event => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  url.search = "";
  if (!urls.has(url.href)) return;
  event.respondWith((async () => {
    const cache = await caches.open(cacheName);
    if (url.href === config) {
      try {
        const fresh = await fetch(request, { cache: "no-cache" });
        if (fresh.ok) { await cache.put(config, fresh.clone()); return fresh; }
      } catch { /* Use the last site configuration offline. */ }
    }
    return (await cache.match(url.href)) || fetch(request);
  })());
});
