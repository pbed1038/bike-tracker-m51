"use strict";

const scope = self.registration.scope;
const prefix = "bike-tracker-shell:" + scope + ":";
const version = "M5.6";
const cacheName = prefix + version;
const paths = ["index.html", "m56-style.css", "m56-bluetooth.js", "m56-dashboard.js",
  "m56-updates.js", "m56-storage.js", "m56-recording.js", "m56-local.js", "m56-workout.js", "m56-app.webmanifest", "m56-icon-192.png", "m56-icon-512.png"];
const assets = paths.map((path) => new URL(path, scope).href);
const [index] = assets;

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    // Fetch the complete release before touching its cache. A mixed CDN rollout
    // must not replace the offline shell.
    const responses = await Promise.all(assets.map((url) => fetch(url, { cache: "reload" })));
    if (responses.some((response) => !response.ok || response.redirected)) {
      throw new Error("Application shell download failed");
    }
    const html = await responses[0].clone().text();
    if (!html.includes('name="bike-tracker-version" content="' + version + '"')) {
      throw new Error("Application shell version mismatch");
    }
    const cache = await caches.open(cacheName);
    await Promise.all(assets.map((url, i) => cache.put(url, responses[i])));
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((key) => key.startsWith(prefix) && key !== cacheName)
      .map((key) => caches.delete(key)));
  })());
});

self.addEventListener("message", (event) => {
  if (event.data === "activate-bike-tracker-update") event.waitUntil(self.skipWaiting());
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  const root = new URL(scope);
  const entry = url.origin === root.origin &&
    (url.pathname === root.pathname || url.pathname === new URL(index).pathname) &&
    request.mode === "navigate";
  const key = entry ? index : url.href;
  if (!assets.includes(key)) return;
  event.respondWith(caches.open(cacheName).then((cache) => cache.match(key))
    .catch(() => undefined).then((cached) => cached || fetch(request)));
});
