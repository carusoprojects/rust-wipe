// Aggiorna i dati dei wipe.
// 1. Legge da Steam la lista dei server Rust, di qualsiasi limite di gruppo.
// 2. Tiene solo quelli in Europa che hanno giocatori (o che si seguono già).
// 3. Registra l'ora di ogni wipe (tag "born" del server) in history.json.
// 4. Chiede a ogni server le sue regole pubbliche (A2S_RULES) per avere sito e immagine della mappa.
// 5. Stima il prossimo wipe e scrive data.json per il sito.
//
// Uso: STEAM_API_KEY=... node scripts/update.mjs <cartella-output>
// Test: MOCK_FILE=servers.json NOW=2026-12-07T03:00:00Z node scripts/update.mjs out

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import dgram from 'node:dgram';
import { fileURLToPath } from 'node:url';

const OUT = process.argv[2] || 'out';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const KEY = process.env.STEAM_API_KEY;
const MOCK = process.env.MOCK_FILE;
const NOW = process.env.NOW ? Date.parse(process.env.NOW) : Date.now();
const NO_GEO = process.env.NO_GEO === '1';

const MIN = 60e3, H = 60 * MIN, D = 24 * H;
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ---------- fusi orari ---------- */
const WD = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const fmts = {};
function parts(ms, tz = 'Europe/Rome') {
  const f = fmts[tz] ||= new Intl.DateTimeFormat('en-GB', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short' });
  const o = {};
  for (const p of f.formatToParts(new Date(ms))) o[p.type] = p.value;
  return { y: +o.year, mo: +o.month, d: +o.day, h: +o.hour, mi: +o.minute, wd: WD[o.weekday] };
}
function offMin(ms, tz) {
  ms -= ms % MIN;
  const p = parts(ms, tz);
  return Math.round((Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi) - ms) / MIN);
}
// ora locale (tz) -> epoch ms
function at(y, mo, d, h, mi, tz = 'Europe/Rome') {
  const g = Date.UTC(y, mo - 1, d, h, mi);
  const first = g - offMin(g, tz) * MIN;
  return g - offMin(first, tz) * MIN;
}
const minOfDay = (ms, tz) => { const p = parts(ms, tz); return p.h * 60 + p.mi; };

// prossima occorrenza dopo t di uno degli slot settimanali {wd, m, tz}
function nextSlot(slots, t) {
  let best = null;
  for (const s of slots) {
    const tz = s.tz || 'Europe/Rome';
    const p = parts(t, tz);
    const add = (s.wd - p.wd + 7) % 7;
    let c = at(p.y, p.mo, p.d + add, Math.floor(s.m / 60), s.m % 60, tz);
    if (c <= t) c = at(p.y, p.mo, p.d + add + 7, Math.floor(s.m / 60), s.m % 60, tz);
    if (best === null || c < best) best = c;
  }
  return best;
}

// force wipe: primo giovedì del mese alle 20:00 ora italiana
function forceOf(y, mo) {
  const p = parts(at(y, mo, 1, 12, 0));
  return at(y, mo, 1 + (4 - p.wd + 7) % 7, 20, 0);
}
function nextForce(t) {
  const p = parts(t);
  const f = forceOf(p.y, p.mo);
  if (f > t) return f;
  return p.mo === 12 ? forceOf(p.y + 1, 1) : forceOf(p.y, p.mo + 1);
}
function isForce(ms) {
  const p = parts(ms);
  return p.wd === 4 && p.d <= 7 && p.h >= 18;
}

/* ---------- lettura nome e tag ---------- */
function parseTags(gt) {
  const list = String(gt || '').split(',').map(s => s.trim()).filter(Boolean);
  const o = { list };
  for (const x of list) {
    let m;
    if ((m = x.match(/^mp(\d+)$/))) o.mp = +m[1];
    else if ((m = x.match(/^cp(\d+)$/))) o.cp = +m[1];
    else if ((m = x.match(/^qp(\d+)$/))) o.qp = +m[1];
    else if ((m = x.match(/^born(\d+)$/))) o.born = +m[1] * 1000;
    else if ((m = x.match(/^ts(\d+)$/))) o.ts = +m[1];
  }
  o.eu = list.includes('EU');
  o.modded = list.includes('modded');
  return o;
}

export function rateOf(name) {
  const m = name.match(/(?<![a-z\d.])(\d{1,9}(?:\.\d+)?)\s?x(?![a-z])/i) || name.match(/(?<![a-z])x\s?(\d{1,9}(?:\.\d+)?)(?![\d])/i);
  const r = m ? +m[1] : 1;
  return r > 0 ? r : 1;
}

const DAYS = [
  [/\b(sun|sunday|sundays)\b/i, 0], [/\b(mon|monday|mondays)\b/i, 1], [/\b(tue|tues|tuesday|tuesdays)\b/i, 2],
  [/\b(wed|wednesday|wednesdays)\b/i, 3], [/\b(thu|thur|thurs|thursday|thursdays)\b/i, 4],
  [/\b(fri|friday|fridays)\b/i, 5], [/\b(sat|saturday|saturdays)\b/i, 6],
];
const CYR_DAYS = [['вс', 0], ['пн', 1], ['вт', 2], ['ср', 3], ['чт', 4], ['пт', 5], ['сб', 6]];
export function nameDays(name) {
  const out = new Set();
  for (const [rx, d] of DAYS) if (rx.test(name)) out.add(d);
  for (const [w, d] of CYR_DAYS) if (new RegExp('(^|[^\\p{L}])' + w + '($|[^\\p{L}])', 'iu').test(name)) out.add(d);
  return [...out];
}

// server che non sono "normali" (aim, training, creative, battlefield, PvE...)
const JUNK = /\b(aim|train(ing)?|ukn|arena|1v1|creative|combat|battlefield|zombies?|pve|minigames?|deathmatch|race|parkour|build(ing)? server|bedwars|gungame)\b/i;

/* ---------- storico e stime ---------- */
function median(a) { const s = [...a].sort((x, y) => x - y); const n = s.length; return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : null; }

function cluster(borns) {
  const slots = [];
  for (const b of borns) {
    const p = parts(b), m = p.h * 60 + p.mi;
    const s = slots.find(x => x.wd === p.wd && Math.abs(x.m - m) <= 90);
    if (s) { s.list.push(m); s.m = Math.round(s.list.reduce((a, c) => a + c, 0) / s.list.length / 5) * 5; }
    else slots.push({ wd: p.wd, m: Math.round(m / 5) * 5, list: [m] });
  }
  return slots.map(({ wd, m, list }) => ({ wd, m, n: list.length }));
}

function predict(name, wipes, tags, known) {
  const borns = wipes.map(w => w[0]);
  const last = borns.at(-1);
  const after = Math.max((last || 0) + 12 * H, NOW - 3 * H);
  const force = nextForce(NOW - 3 * H);
  let nw = null, cf = null, sl = [];

  if (known) {
    sl = known.slots;
    nw = nextSlot(sl, after);
    cf = 'dichiarato';
  } else if (last) {
    const recent = borns.filter(b => b > NOW - 60 * D);
    const ints = recent.slice(1).map((b, i) => b - recent[i]);
    const med = median(ints);
    const normal = borns.filter(b => !isForce(b) && b > NOW - 35 * D);
    const hint = nameDays(name);

    if (med !== null && med > 20 * D) {
      nw = force; cf = 'mensile';
    } else if (med !== null && med > 8.5 * D) {
      const step = Math.round(med / (7 * D)) * 7 * D;
      nw = last + step;
      while (nw < NOW - 3 * H) nw += step;
      cf = 'storico';
      sl = cluster(normal.slice(-1));
    } else if (normal.length) {
      sl = cluster(normal);
      if (normal.length === 1 && hint.length) {
        const t = sl[0].m;
        if (hint.includes(sl[0].wd)) sl = hint.map(wd => ({ wd, m: t, n: 1 }));
      }
      if (normal.length >= 2 || hint.length || tags.list.includes('^w')) {
        nw = nextSlot(sl, after);
        cf = normal.length >= 2 ? 'storico' : 'stima';
      }
    } else if (/\b(monthly|mensile)\b/i.test(name)) {
      nw = force; cf = 'mensile';
    } else if (hint.length && wipes.length) {
      // abbiamo solo il force wipe: il giorno dal nome, l'ora non la sappiamo ancora
      sl = hint.map(wd => ({ wd, m: null, n: 0 }));
      cf = 'giorno';
    }
  }
  if (nw && nw > force) { nw = force; cf = 'force'; }
  // giorni e orari "di solito" sempre in ora italiana
  const slRome = sl.map(s => {
    if (s.m == null || !s.tz || s.tz === 'Europe/Rome') return [s.wd, s.m];
    const p = parts(nextSlot([s], NOW));
    return [p.wd, p.h * 60 + p.mi];
  });
  return { nw, cf, sl: slRome };
}

/* ---------- Steam ---------- */
async function steamList(filter, tries = 3) {
  const u = 'https://api.steampowered.com/IGameServersService/GetServerList/v1/?key=' + encodeURIComponent(KEY) + '&limit=20000&filter=' + encodeURIComponent(filter);
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(u, { signal: AbortSignal.timeout(90e3) });
      if (r.status === 403 || r.status === 401) throw Object.assign(new Error('Chiave Steam rifiutata (HTTP ' + r.status + '): controlla il secret STEAM_API_KEY'), { fatal: true });
      if (r.ok) return (await r.json())?.response?.servers || [];
      console.error('Steam HTTP', r.status);
    } catch (e) {
      if (e.fatal) throw e;
      console.error('Steam errore:', e.message);
    }
    if (i < tries - 1) await sleep(5000 * (i + 1));
  }
  throw new Error('Steam non risponde dopo ' + tries + ' tentativi');
}

async function loadServers() {
  if (MOCK) return JSON.parse(await readFile(MOCK, 'utf8'));
  if (!KEY) throw new Error('Manca STEAM_API_KEY: aggiungila nei secret del repo (vedi README)');
  // Più richieste, poi si uniscono (i doppioni li toglie main). La lista completa può arrivare
  // tagliata dal limite di Steam, quindi si chiedono a parte i server con giocatori, quelli col
  // tag EU e i duo e trio. Se una richiesta fallisce bastano le altre.
  const base = '\\appid\\252490', all = [];
  for (const [f, label] of [[base + '\\empty\\1', 'con giocatori'], [base + '\\gametype\\EU', 'tag EU'], [base + '\\gametype\\ts2', 'duo'], [base + '\\gametype\\ts3', 'trio'], [base, 'lista completa']]) {
    try {
      const l = await steamList(f, 2);
      console.log('Steam, ' + label + ':', l.length);
      for (const s of l) all.push(s);
    } catch (e) {
      if (e.fatal) throw e;
      console.error('Steam, ' + label + ':', e.message);
    }
  }
  if (!all.length) throw new Error('Steam non ha dato nessun server');
  return all;
}

/* ---------- geolocalizzazione: continente e paese, in cache come "EU:DE" ---------- */
async function geolocate(ips) {
  const res = {};
  for (let i = 0; i < ips.length; i += 100) {
    const batch = ips.slice(i, i + 100);
    try {
      const r = await fetch('http://ip-api.com/batch?fields=status,continentCode,countryCode,query', { method: 'POST', body: JSON.stringify(batch), headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(20e3) });
      if (r.status === 429) { console.error('ip-api: limite raggiunto, riprovo al prossimo giro'); break; }
      const j = await r.json();
      for (const x of j) if (x.status === 'success') res[x.query] = (x.continentCode || '?') + ':' + (x.countryCode || '');
      const left = +r.headers.get('x-rl'), ttl = +r.headers.get('x-ttl');
      await sleep(left === 0 ? (ttl + 1) * 1000 : 4200);
    } catch (e) {
      console.error('ip-api errore:', e.message);
      break;
    }
  }
  return res;
}

/* ---------- sito e mappa del server (A2S_RULES, il protocollo dei server browser) ---------- */
// Risponde con le regole pubbliche del server: tra le altre url (server.url) e map_image_url.
function a2sRules(ip, port, timeout = 2500) {
  return new Promise(resolve => {
    const sock = dgram.createSocket('udp4'), parts = new Map();
    let done = false;
    const finish = v => { if (done) return; done = true; clearTimeout(t); try { sock.close(); } catch { } resolve(v); };
    const t = setTimeout(() => finish(null), timeout);
    const ask = ch => sock.send(Buffer.concat([Buffer.from([0xff, 0xff, 0xff, 0xff, 0x56]), ch]), port, ip, e => { if (e) finish(null); });
    const parse = b => {
      if (b[4] === 0x41) return ask(b.subarray(5, 9));   // il server chiede di ripetere con il suo codice
      if (b[4] !== 0x45) return finish(null);
      const out = {}; let i = 7;
      const str = () => { const j = b.indexOf(0, i), s = b.toString('utf8', i, j < 0 ? b.length : j); i = j < 0 ? b.length : j + 1; return s; };
      while (i < b.length) { const k = str(); out[k] = str(); }
      finish(out);
    };
    sock.on('error', () => finish(null));
    sock.on('message', b => {
      if (b.length < 5) return;
      const head = b.readInt32LE(0);
      if (head === -1) return parse(b);
      // risposta divisa in più pacchetti: id, totale, numero, dimensione, poi i dati
      if (head !== -2 || b.length < 12 || b.readInt32LE(4) < 0) return;
      parts.set(b[9], b.subarray(12));
      if (parts.size === b[8]) parse(Buffer.concat([...Array(b[8]).keys()].map(n => parts.get(n) || Buffer.alloc(0))));
    });
    ask(Buffer.from([0xff, 0xff, 0xff, 0xff]));
  });
}
// tiene solo indirizzi web normali: il valore lo scrive chi gestisce il server
function webUrl(u) {
  u = String(u || '').trim();
  if (!u || u.length > 300) return '';
  if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
  try { const x = new URL(u); return /^https?:$/.test(x.protocol) && x.hostname.includes('.') ? x.href : ''; } catch { return ''; }
}

/* ---------- main ---------- */
async function main() {
  await mkdir(OUT, { recursive: true });
  let hist = {};
  try { hist = JSON.parse(await readFile(path.join(OUT, 'history.json'), 'utf8')); } catch { }
  hist.v = 1; hist.s ||= {}; hist.geo ||= {};
  const known = JSON.parse(await readFile(path.join(HERE, 'known.json'), 'utf8')).map(k => ({
    rx: new RegExp(k.rx, 'i'),
    slots: k.slots.map(([wd, hm, tz]) => ({ wd, m: +hm.slice(0, 2) * 60 + +hm.slice(3, 5), tz: tz || 'Europe/Rome' })),
    note: k.note || null,
  }));

  const raw = await loadServers();
  console.log('Server dalla lista Steam:', raw.length);

  // pulizia e deduplica
  const seen = new Map();
  for (const s of raw) {
    if (s.appid && s.appid !== 252490) continue;
    const ip = String(s.addr || '').split(':')[0];
    if (!ip || !s.gameport) continue;
    const t = parseTags(s.gametype);
    const name = String(s.name || '').replace(/\s+/g, ' ').trim();
    if (!name || JUNK.test(name)) continue;
    seen.set(ip + ':' + s.gameport, { ip, qp: +String(s.addr).split(':')[1] || 0, key: ip + ':' + s.gameport, name, t, players: t.cp ?? s.players ?? 0, max: t.mp ?? s.max_players ?? 0 });
  }

  // Si seguono solo i server vivi: con giocatori, già in storico o con orario dichiarato.
  // Quelli vuoti e mai visti sono migliaia e non servono a nessuno.
  const cand = [...seen.values()].filter(s => s.players > 0 || hist.s[s.key] || known.some(k => k.rx.test(s.name)));
  console.log('Server da seguire:', cand.length, 'su', seen.size);

  // Europa: tag EU, oppure IP in Europa
  const cont = ip => (hist.geo[ip] || '').split(':')[0], country = ip => (hist.geo[ip] || '').split(':')[1] || null;
  if (!NO_GEO) {
    // Il paese serve al filtro del sito: si cerca anche per i server col tag EU
    // e per le voci vecchie della cache, che avevano solo il continente.
    // Al massimo 2500 IP per giro (circa due minuti), partendo dai server più pieni: gli altri al giro dopo.
    const need = [...new Set(cand.filter(s => !(s.ip in hist.geo) || ((s.t.eu || cont(s.ip) === 'EU') && !hist.geo[s.ip].includes(':'))).sort((a, b) => b.players - a.players).map(s => s.ip))].slice(0, 2500);
    if (need.length) {
      console.log('Geolocalizzo', need.length, 'IP');
      Object.assign(hist.geo, await geolocate(need));
    }
  }
  const eu = cand.filter(s => s.t.eu || cont(s.ip) === 'EU');
  console.log('Server EU:', eu.length);

  // storico wipe
  for (const s of eu) {
    const h = hist.s[s.key] ||= { w: [] };
    h.n = s.name; h.ls = NOW;
    const b = s.t.born;
    if (b && b <= NOW + H) {
      const last = h.w.at(-1);
      // [ora wipe, picco giocatori, 1 se l'abbiamo visto partire (picco affidabile)]
      if (!last || b - last[0] > 6 * H) h.w.push([b, s.players, NOW - b <= 3 * H ? 1 : 0]);
      else if (Math.abs(b - last[0]) <= 6 * H) { last[0] = Math.max(last[0], b); last[1] = Math.max(last[1], s.players); }
      h.w = h.w.slice(-12);
    }
  }
  for (const [k, h] of Object.entries(hist.s)) if (h.ls < NOW - 21 * D) delete hist.s[k];

  // sito e mappa: si richiedono dopo ogni wipe (la mappa cambia) e comunque ogni 6 ore.
  // Se un server non risponde si riprova dopo 3 ore. Al massimo 1000 per giro, dai più pieni.
  if (!NO_GEO) {
    const todo = eu.filter(s => { const h = hist.s[s.key]; return s.qp && !(h.ut > NOW - 6 * H && h.ut >= Math.min(s.t.born || 0, NOW)); }).sort((a, b) => b.players - a.players).slice(0, 1000);
    console.log('Chiedo sito e mappa a', todo.length, 'server');
    for (let i = 0; i < todo.length; i += 25) {
      await Promise.all(todo.slice(i, i + 25).map(async s => {
        const h = hist.s[s.key], r = await a2sRules(s.ip, s.qp);
        if (r) { h.u = webUrl(r.url); h.mi = webUrl(r.map_image_url); h.ut = NOW; }
        else h.ut = Math.max(NOW - 3 * H, Math.min(s.t.born || 0, NOW));
      }));
    }
  }

  // dati per il sito
  const out = [];
  for (const s of eu) {
    const h = hist.s[s.key];
    const done = h.w.slice(0, -1).filter(w => w[2]).slice(-3).map(w => w[1]).filter(x => x > 0);
    const ex = done.length ? Math.round(done.reduce((a, c) => a + c, 0) / done.length) : null;
    const peakNow = h.w.at(-1)?.[1] || 0;
    const k = known.find(k => k.rx.test(s.name));
    // duo e trio entrano con almeno un giocatore; gli altri gruppi sono molti di più
    // e entrano solo se arrivano ad almeno 5
    if (!k && Math.max(s.players, peakNow, ex || 0) < (s.t.ts === 2 || s.t.ts === 3 ? 1 : 5)) continue;
    const p = predict(s.name, h.w, s.t, k);
    out.push({
      n: s.name, c: s.key, cc: country(s.ip), g: s.t.ts || 0, r: rateOf(s.name), md: s.t.modded ? 1 : 0,
      p: s.players, m: s.max, q: s.t.qp || 0,
      lw: s.t.born ? Math.round(s.t.born / 1000) : null,
      nw: p.nw ? Math.round(p.nw / 1000) : null, cf: p.cf, sl: p.sl,
      ex, pk: peakNow, nh: h.w.length, no: k?.note || null,
      w: h.u || null, mp: h.mi || null,
    });
  }
  out.sort((a, b) => (a.nw ?? 9e12) - (b.nw ?? 9e12) || b.p - a.p);

  const data = { v: 1, u: Math.round(NOW / 1000), fw: Math.round(nextForce(NOW - 3 * H) / 1000), s: out };
  await writeFile(path.join(OUT, 'data.json'), JSON.stringify(data));
  await writeFile(path.join(OUT, 'history.json'), JSON.stringify(hist));
  console.log('Scritti', out.length, 'server in data.json');
}

main().catch(e => { console.error('ERRORE:', e.message); process.exit(1); });
