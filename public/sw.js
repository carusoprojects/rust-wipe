// Wipe Rust EU: senza rete il sito si apre lo stesso, con gli ultimi dati visti.
// Prima si prova sempre la rete (così non resta mai una versione vecchia); la copia serve solo
// se la rete manca o non risponde entro 5 secondi. Si tengono solo la pagina e data.json.
const CACHE = "rw1", KEEP = ["/", "/data.json"];
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(
  caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())
));
self.addEventListener("fetch", e => {
  const r = e.request, u = new URL(r.url);
  if (r.method !== "GET" || u.origin !== location.origin) return;
  const key = r.mode === "navigate" ? "/" : u.pathname;
  if (!KEEP.includes(key)) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE), old = await cache.match(key);
    const net = fetch(r).then(res => { if (res.ok) e.waitUntil(cache.put(key, res.clone())); return res; });
    if (!old) return net;
    net.catch(() => {});
    const slow = new Promise(done => setTimeout(done, 5000, old));
    return Promise.race([net.catch(() => old), slow]);
  })());
});
