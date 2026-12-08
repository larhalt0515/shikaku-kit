const CACHE = 'study-kit-v6';
const SHELL = [
  './', './index.html', './styles.css', './app.js', './config.json',
  './manifest.webmanifest', './icons/icon.svg', './packs/manifest.json'
];

async function precacheConfiguredPack(cache) {
  const configResponse = await cache.match(new URL('./config.json', self.registration.scope).href);
  const config = await configResponse.json();
  const manifestUrl = new URL(config.packManifest, self.registration.scope);
  if (manifestUrl.origin !== self.location.origin) throw new Error('pack manifest must be same-origin');
  await cache.add(manifestUrl.href);
  const manifestResponse = await cache.match(manifestUrl.href);
  const manifest = await manifestResponse.json();
  const entry = manifest.packs?.find((item) => item.packId === config.packId);
  if (!entry || !Number.isInteger(entry.packVersion) || typeof entry.path !== 'string') throw new Error('configured pack is missing from the manifest');
  const packUrl = new URL(entry.path, self.registration.scope);
  if (packUrl.origin !== self.location.origin) throw new Error('question pack must be same-origin');
  await cache.add(packUrl.href);
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await cache.addAll(SHELL);
    await precacheConfiguredPack(cache);
  })());
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((key) => key.startsWith('study-kit-') && key !== CACHE).map((key) => caches.delete(key)))));
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET' || new URL(request.url).origin !== self.location.origin) return;
  event.respondWith((async () => {
    const cached = await caches.match(request);
    if (cached) return cached;
    try {
      const response = await fetch(request);
      if (response.ok) {
        const cache = await caches.open(CACHE);
        await cache.put(request, response.clone());
      }
      return response;
    } catch (error) {
      if (request.mode === 'navigate') return (await caches.match('./index.html')) || Response.error();
      throw error;
    }
  })());
});
