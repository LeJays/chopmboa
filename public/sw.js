/**
 * ChopMboa — Service Worker
 * Gère les notifications push en arrière-plan (Web Push API).
 * Ce fichier est servi statiquement depuis /sw.js et enregistré
 * par src/main.tsx au démarrage de l'application.
 */

const CACHE_NAME = "chopmboa-v2";

// Cache l'enveloppe de l'application et ses assets principaux pour permettre
// le rechargement de l'interface après une coupure réseau.
self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    try {
      const response = await fetch("/", { cache: "reload" });
      if (response.ok) {
        const html = await response.clone().text();
        await cache.put("/", response);
        const assets = [...html.matchAll(/(?:src|href)=["']([^"']+)["']/g)]
          .map((match) => new URL(match[1], self.location.origin))
          .filter((url) => url.origin === self.location.origin && (url.pathname.startsWith("/assets/") || url.pathname === "/manifest.webmanifest" || url.pathname === "/logo.svg"))
          .map((url) => url.href);
        await Promise.all(assets.map((asset) => cache.add(asset).catch(() => undefined)));
      }
    } catch { /* l'installation reste possible si le réseau coupe */ }
    self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter((name) => name.startsWith("chopmboa-") && name !== CACHE_NAME).map((name) => caches.delete(name)));
    await self.clients.claim();
  })());
});

// Les requêtes API restent réseau uniquement. Les fichiers applicatifs déjà
// consultés peuvent être relus du cache et les routes SPA retombent sur index.
self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith("/api/") || url.pathname === "/sw.js") return;

  if (request.mode === "navigate") {
    event.respondWith((async () => {
      try {
        const response = await fetch(request);
        if (response.ok) (await caches.open(CACHE_NAME)).put("/", response.clone());
        return response;
      } catch {
        return (await caches.match(request)) || (await caches.match("/")) || Response.error();
      }
    })());
    return;
  }

  if (url.pathname.startsWith("/assets/") || url.pathname === "/logo.svg" || url.pathname === "/manifest.webmanifest") {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      const cached = await cache.match(request);
      if (cached) return cached;
      const response = await fetch(request);
      if (response.ok) await cache.put(request, response.clone());
      return response;
    })());
  }
});

/**
 * Réception d'un push venant du serveur.
 * Le payload JSON attendu :
 * {
 *   title: string,
 *   body: string,
 *   icon?: string,
 *   badge?: string,
 *   tag?: string,        // déduplique les notifications du même type
 *   url?: string,        // URL à ouvrir au clic
 *   data?: object
 * }
 */
self.addEventListener("push", (event) => {
  if (!event.data) return;

  let payload;
  try {
    payload = event.data.json();
  } catch {
    payload = { title: "ChopMboa", body: event.data.text() };
  }

  const {
    title = "ChopMboa",
    body = "",
    icon = "/logo.svg",
    badge = "/logo.svg",
    tag,
    url = "/",
    data = {},
  } = payload;

  const options = {
    body,
    icon,
    badge,
    tag,
    data: { url, ...data },
    vibrate: [200, 100, 200],
    requireInteraction: false,
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

/**
 * Clic sur la notification — ouvre ou focus l'onglet correspondant.
 */
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const targetUrl = event.notification.data?.url ?? "/";

  event.waitUntil(
    self.clients
      .matchAll({ type: "window", includeUncontrolled: true })
      .then((clientList) => {
        // Si un onglet est déjà ouvert sur ce domaine, on le focus
        for (const client of clientList) {
          if (client.url.includes(self.location.origin) && "focus" in client) {
            client.focus();
            client.navigate(targetUrl);
            return;
          }
        }
        // Sinon ouvrir un nouvel onglet
        if (self.clients.openWindow) {
          return self.clients.openWindow(targetUrl);
        }
      }),
  );
});
