const CACHE_NAME = 'santa-radar-v26';

// Everything the app needs to start without network.
const APP_SHELL = [
  './',
  './index.html',
  './manifest.json',
  './styles.css',
  './tailwind.config.js',
  './brand-logos-data.js',
  './belarus-stores.js',
  './brand-data.js',
  './app-media-stores.js',
  './app-store-map.js',
  './vendor/leaflet/leaflet.js',
  './vendor/leaflet/leaflet.css',
  './app-camera-voice.js',
  './app-ai-agents.js',
  './app-core.js',
  './app-help.js',
  './vendor/tailwindcss.js',
  './vendor/all.min.css',
  './vendor/inter.css',
  './vendor/html5-qrcode.min.js',
  './vendor/mqtt.min.js',
  './vendor/webfonts/fa-solid-900.woff2',
  './vendor/webfonts/fa-regular-400.woff2',
  './vendor/webfonts/fa-brands-400.woff2',
  './vendor/fonts/inter-latin.woff2',
  './vendor/fonts/inter-latin-ext.woff2',
  './vendor/fonts/inter-cyrillic.woff2',
  './vendor/fonts/inter-cyrillic-ext.woff2',
  './assets/logos/santa_retail.png',
  './assets/icons/icon-192.png',
  './assets/icons/icon-512.png',
  './assets/logos/bremor.png',
  './assets/logos/savushkin.png',
  './assets/logos/times_cafe.png',
  './assets/logos/hotel_molodezhnaya.png'
];

self.addEventListener('install', event => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then(cache =>
      // Add one by one so a single missing file doesn't break the whole install
      Promise.all(APP_SHELL.map(url => cache.add(url).catch(() => {})))
    )
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k)))
    )
  );
  self.clients.claim();
});

// Network first (fresh code after deploy), cache as offline fallback.
self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return;

  event.respondWith(
    fetch(req)
      .then(response => {
        if (response && response.status === 200) {
          const clone = response.clone();
          caches.open(CACHE_NAME).then(cache => cache.put(req, clone)).catch(() => {});
        }
        return response;
      })
      .catch(() =>
        caches.match(req, { ignoreSearch: req.mode === 'navigate' })
          .then(hit => hit || (req.mode === 'navigate' ? caches.match('./index.html') : undefined))
      )
  );
});
