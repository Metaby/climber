// Service worker: installability, an offline copy of the app shell, Web Push (approvals,
// questions), notification taps.
//
// Network first: the app always loads the current files when the relay answers (so updates
// arrive on the next open), and falls back to the last good copy only when the network fails
// or hangs, so the app still opens offline and shows "relay offline" instead of an error page.
// Any answer from the network is used as is (a login page from a proxy must reach the user);
// only good same-origin answers are cached. API calls (/history, /me, ...) are never cached.
const CACHE = "climber-shell-v1";
const SHELL = new Set(["/", "/index.html", "/app.js", "/chat-ui.js", "/chat.css", "/manifest.webmanifest",
  "/icon.svg", "/icon-192.png", "/icon-512.png", "/favicon.png", "/apple-touch-icon.png", "/badge-96.png"]);
const NETWORK_WAIT_MS = 6000;

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k !== CACHE) await caches.delete(k);
  await self.clients.claim();
})()));

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  const navigate = req.mode === "navigate";
  if (!navigate && !SHELL.has(url.pathname)) return;
  const key = navigate ? "/" : url.pathname;
  e.respondWith(networkFirst(req, key));
});

async function networkFirst(req, key) {
  const cache = await caches.open(CACHE);
  const network = fetch(req).then((res) => {
    if (res.ok && res.type === "basic") cache.put(key, res.clone()).catch(() => {});
    return res;
  });
  network.catch(() => {}); // a late failure after the timeout is not an error
  const timeout = new Promise((resolve) => setTimeout(() => resolve(null), NETWORK_WAIT_MS));
  try {
    const res = await Promise.race([network, timeout]);
    if (res) return res;
  } catch { /* offline: use the copy */ }
  const copy = await cache.match(key);
  if (copy) return copy;
  return network; // nothing cached yet: wait for the network after all
}
self.addEventListener("push", (e) => {
  let data = {};
  try { data = e.data ? e.data.json() : {}; } catch { data = { body: e.data ? e.data.text() : "" }; }
  // Answered elsewhere (VS Code, auto mode, another device): close that notification.
  if (data.dismiss) {
    e.waitUntil(self.registration.getNotifications({ tag: String(data.dismiss) }).then((ns) => ns.forEach((n) => n.close())));
    return;
  }
  e.waitUntil(self.registration.showNotification(data.title || "Climber", {
    body: data.body || "", tag: data.tag || "climber", renotify: true, icon: "icon-192.png", badge: "badge-96.png", // Android draws neither SVG; the badge is a white silhouette
    data: { sessionId: data.sessionId || "" },
  }));
});
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const sid = e.notification.data && e.notification.data.sessionId;
  // Open exactly that chat: switch the open app to it, or start the app with it.
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(async (cs) => {
    const c = cs[0];
    if (c) {
      const focused = await c.focus().catch(() => c);
      if (sid) (focused || c).postMessage({ type: "open-session", sessionId: sid });
      return;
    }
    return self.clients.openWindow(sid ? "./?session=" + encodeURIComponent(sid) : ".");
  }));
});
