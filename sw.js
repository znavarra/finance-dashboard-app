// Keeps every file the app needs, so it opens and runs offline.
// The build fills in VERSION and ASSETS.
const VERSION = "38e9360418fc";
const ASSETS = [
  "./",
  "app.js",
  "app.zip",
  "apple-touch-icon.png",
  "bridge.js",
  "icon-192.png",
  "icon-512.png",
  "index.html",
  "manifest.webmanifest",
  "plotly.min.js",
  "pyodide/annotated_types-0.7.0-py3-none-any.whl",
  "pyodide/fonttools-4.62.1-py3-none-any.whl",
  "pyodide/numpy-2.4.6-cp314-cp314-pyemscripten_2026_0_wasm32.whl",
  "pyodide/pillow-12.2.0-cp314-cp314-pyemscripten_2026_0_wasm32.whl",
  "pyodide/pydantic-2.12.5-py3-none-any.whl",
  "pyodide/pydantic_core-2.41.5-cp314-cp314-pyemscripten_2026_0_wasm32.whl",
  "pyodide/pyodide-lock.json",
  "pyodide/pyodide.asm.mjs",
  "pyodide/pyodide.asm.wasm",
  "pyodide/pyodide.mjs",
  "pyodide/python_stdlib.zip",
  "pyodide/typing_extensions-4.15.0-py3-none-any.whl",
  "pyodide/typing_inspection-0.4.2-py3-none-any.whl",
  "style.css",
  "wheels.js",
  "wheels/defusedxml-0.7.1-py2.py3-none-any.whl",
  "wheels/fpdf2-2.9.0-py3-none-any.whl",
  "wheels/ruamel_yaml-0.19.1-py3-none-any.whl",
  "worker.js"
];
const CACHE = `finance-dashboard-${VERSION}`;

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET" || new URL(request.url).origin !== self.location.origin) return;
  event.respondWith(
    caches.open(CACHE).then(async (cache) => {
      const url = new URL(request.url);
      const key = url.pathname.endsWith("/") ? new Request(url.pathname + "index.html") : request;
      const hit = await cache.match(key, { ignoreSearch: true });
      if (hit) return hit;
      const response = await fetch(request);
      if (response.ok) cache.put(key, response.clone());
      return response;
    }),
  );
});
