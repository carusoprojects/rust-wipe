// Aggiorna i dati dei wipe.
// 1. Legge da Steam la lista dei server Rust, di qualsiasi limite di gruppo.
// 2. Tiene solo quelli in Europa che hanno giocatori (o che si seguono già).
// 3. Registra l'ora di ogni wipe (tag "born" del server) in history.json.
// 4. Chiede a ogni server le sue regole pubbliche (A2S_RULES) per avere sito e immagine della mappa.
//    Dalla descrizione legge anche giorno e ora del wipe, quando il server li dichiara.
// 5. Stima il prossimo wipe, conta quante volte la stima è stata rispettata e scrive data.json per il sito.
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
  // I tag corti di Rust a volte arrivano attaccati ("^o^z"): ^m mensile, ^b ogni due settimane,
  // ^w settimanale, ^v vanilla, ^c creativo. vN è la versione del protocollo di rete.
  const list = String(gt || '').split(/,|(?=\^)/).map(s => s.trim()).filter(Boolean);
  const o = { list };
  for (const x of list) {
    let m;
    if ((m = x.match(/^mp(\d+)$/))) o.mp = +m[1];
    else if ((m = x.match(/^cp(\d+)$/))) o.cp = +m[1];
    else if ((m = x.match(/^qp(\d+)$/))) o.qp = +m[1];
    else if ((m = x.match(/^born(\d+)$/))) o.born = +m[1] * 1000;
    else if ((m = x.match(/^ts(\d+)$/))) o.ts = +m[1];
    else if ((m = x.match(/^v(\d+)$/))) o.v = +m[1];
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
// Server di prova: quelli del ramo "staging" del gioco e quelli che si chiamano test.
// I server creativi (oggetti dal menu F1, niente wipe che conti) si riconoscono dal tag ^c.
const TEST = /\bstaging\b|\btest(?:ing)?\b|тест/i;
// Server che si dichiarano europei nel nome ("[EU]", "EU Monday", "Europe"): servono quando manca il tag EU
// e l'IP risulta fuori Europa, come succede dietro certe protezioni dagli attacchi.
const EUNAME = /(?<![A-Za-z])(?:EU|Europe|Europa)(?![A-Za-z])/;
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

// now: il momento in cui si fa la stima (di solito adesso; accuracy la rifà nel passato).
// days: giorni del wipe letti dalla descrizione, usati se il nome non ne dice.
function predict(name, wipes, tags, known, now = NOW, days = []) {
  const borns = wipes.map(w => w[0]);
  const last = borns.at(-1);
  const after = Math.max((last || 0) + 12 * H, now - 3 * H);
  const force = nextForce(now - 3 * H);
  let nw = null, cf = null, sl = [];

  if (known) {
    sl = known.slots;
    nw = nextSlot(sl, after);
    // "Next wipe: 13/12 17:00 CET": se il server dice la data, vale quella
    if (known.next > now - 3 * H) nw = known.next;
    cf = 'dichiarato';
  } else if (last) {
    const recent = borns.filter(b => b > now - 60 * D);
    const ints = recent.slice(1).map((b, i) => b - recent[i]);
    const med = median(ints);
    const normal = borns.filter(b => !isForce(b) && b > now - 35 * D);
    const hint = nameDays(name);
    if (!hint.length) hint.push(...days);
    // cadenza dichiarata dal server, nei tag o nel nome. Vale finché lo storico non dice altro.
    const short = med !== null && med <= 8.5 * D;
    const monthly = tags.list.includes('^m') || /\b(monthly|mensile)\b/i.test(name);
    const biweekly = tags.list.includes('^b') || /\bbi-?\s?weekly\b/i.test(name);
    const weekly = tags.list.includes('^w') || /(?<!bi-?\s?)\bweekly\b/i.test(name);

    if (med !== null && med > 20 * D) {
      nw = force; cf = 'mensile';
    } else if (med !== null && med > 8.5 * D) {
      const step = Math.round(med / (7 * D)) * 7 * D;
      nw = last + step;
      while (nw < now - 3 * H) nw += step;
      cf = 'storico';
      sl = cluster(normal.slice(-1));
    } else if (monthly && !short && normal.length < 2) {
      nw = force; cf = 'mensile';
    } else if (biweekly && !short && normal.length < 2) {
      nw = last + 14 * D;
      while (nw < now - 3 * H) nw += 14 * D;
      cf = 'stima';
      sl = cluster(normal.slice(-1));
    } else if (normal.length) {
      sl = cluster(normal);
      if (normal.length === 1 && hint.length) {
        const t = sl[0].m;
        if (hint.includes(sl[0].wd)) sl = hint.map(wd => ({ wd, m: t, n: 1 }));
      }
      // Con un solo wipe visto fuori dal force wipe si stima lo stesso giorno e la stessa ora
      // della settimana dopo: è la cadenza più comune, e sul sito si legge "stima".
      nw = nextSlot(sl, after);
      cf = normal.length >= 2 ? 'storico' : 'stima';
    } else if (hint.length && wipes.length) {
      // abbiamo solo il force wipe: il giorno dal nome, l'ora non la sappiamo ancora
      sl = hint.map(wd => ({ wd, m: null, n: 0 }));
      cf = 'giorno';
    } else if (weekly) {
      // settimanale e visto solo al force wipe (giovedì): si stima il giovedì dopo, alla stessa ora
      nw = last + 7 * D;
      while (nw < now - 3 * H) nw += 7 * D;
      // l'ora del force wipe dipende dall'aggiornamento del gioco: si arrotonda alla mezz'ora
      nw = Math.round(nw / (30 * MIN)) * 30 * MIN;
      cf = 'stima';
    }
  }
  // Senza altre notizie resta il force wipe: quel giorno wipano tutti i server.
  if (!nw && cf !== 'giorno') { nw = force; cf = 'force'; }
  if (nw && nw > force) { nw = force; cf = 'force'; }
  // giorni e orari "di solito" sempre in ora italiana
  const slRome = sl.map(s => {
    if (s.m == null || !s.tz || s.tz === 'Europe/Rome') return [s.wd, s.m];
    const p = parts(nextSlot([s], NOW));
    return [p.wd, p.h * 60 + p.mi];
  });
  return { nw, cf, sl: slRome };
}

// Puntualità: per ognuno degli ultimi wipe visti (force wipe esclusi) si rifà la stima come appariva sul sito
// subito dopo il wipe precedente, e si guarda se quello vero è arrivato entro 45 minuti dall'orario indicato.
// Torna [rispettati, contati], o null se non c'è ancora niente da contare.
const TOL = 45 * MIN;
function accuracy(name, wipes, tags, known, days) {
  let hit = 0, tot = 0;
  for (let i = Math.max(1, wipes.length - 6); i < wipes.length; i++) {
    const b = wipes[i][0];
    if (isForce(b)) continue;
    const p = predict(name, wipes.slice(0, i), tags, known && { ...known, next: 0 }, wipes[i - 1][0] + 12 * H + MIN, days);
    if (!p.nw || p.cf === 'force' || p.cf === 'mensile') continue;
    tot++;
    if (Math.abs(p.nw - b) <= TOL) hit++;
  }
  return tot ? [hit, tot] : null;
}

/* ---------- orario dichiarato nella descrizione del server ---------- */
// La descrizione la scrive chi gestisce il server e arriva con A2S_RULES (description_0, description_1...).
// Si leggono solo le righe che parlano del wipe della mappa e che dicono un giorno della settimana:
// "Map wipes every Monday 14:00 CET", "Вайп карты каждую субботу в 13:00 (мск)", "Mondays @ 3PM UK / 4PM CET".
// Wipe mensili, ogni due settimane o dei soli progetti non interessano: li gestisce già la stima.
const DAY_WORDS = [
  [/\b(sundays?|sonntags?|domingos?|dimanche)\b|воскресень/i, 0],
  [/\b(mondays?|montags?|lunes|lundi)\b|понедельник/i, 1],
  [/\b(tuesdays?|dienstags?|martes|mardi)\b|вторник/i, 2],
  [/\b(wednesdays?|mittwochs?|mi[eé]rcoles|mercredi)\b|(^|[^\p{L}])сред[ауеыо]/iu, 3],
  [/\b(thursdays?|donnerstags?|jueves|jeudi)\b|четверг/i, 4],
  [/\b(fridays?|freitags?|viernes|vendredi)\b|пятниц/i, 5],
  [/\b(saturdays?|samstags?|s[aá]bados?|samedi)\b|суббот/i, 6],
];
const lineDays = s => [...new Set([...nameDays(s), ...DAY_WORDS.filter(([rx]) => rx.test(s)).map(x => x[1])])];
// fuso scritto vicino all'ora. GMT lo si legge come ora di Londra: chi lo scrive di solito intende quella.
function tzOf(s) {
  s = s.toLowerCase();
  const o = s.match(/\b(?:utc|gmt)\s*([+-])\s*(\d{1,2})\b/);
  if (o) return +o[2] ? 'Etc/GMT' + (o[1] === '+' ? '-' : '+') + +o[2] : 'UTC';
  if (/\b(cet|cest|mez|mesz|berlin|german|paris|amsterdam|madrid|warsaw|stockholm)\b/.test(s)) return 'Europe/Berlin';
  if (/\b(bst|uk|london|british|gmt)\b/.test(s)) return 'Europe/London';
  if (/\butc\b/.test(s)) return 'UTC';
  if (/\b(msk|moscow)\b|мск|москв/.test(s)) return 'Europe/Moscow';
  if (/\b(est|edt|eastern)\b/.test(s)) return 'America/New_York';
  if (/\b(pst|pdt|pacific)\b/.test(s)) return 'America/Los_Angeles';
  if (/\b(cst|cdt)\b/.test(s)) return 'America/Chicago';
  if (/\b(eet|eest|helsinki|kyiv|kiev)\b/.test(s)) return 'Europe/Helsinki';
  if (/\b(trt|istanbul|turkey)\b|türkiye/.test(s)) return 'Europe/Istanbul';
  return '';
}
// ore scritte nella riga: [minuti dalla mezzanotte, fuso o '']. Servono i minuti ("14:00") o am/pm ("3PM"),
// così date come 07.12, moltiplicatori e limiti di squadra non vengono presi per orari.
function lineTimes(s) {
  const out = [];
  for (const m of s.matchAll(/(?<![\d:.\/])(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?![\d\/]|\.\d)/gi)) {
    if (m[2] === undefined && !m[3]) continue;
    let hh = +m[1]; const mi = +(m[2] || 0), ap = (m[3] || '').toLowerCase();
    if (mi > 59 || hh > 23 || (ap && (hh < 1 || hh > 12))) continue;
    if (ap) hh = hh % 12 + (ap === 'pm' ? 12 : 0);
    out.push([hh * 60 + mi, tzOf(s.slice(m.index + m[0].length).match(/^[^\d|,;]{0,18}/)[0].split('/')[0])]);
  }
  return out;
}
// Torna { slots: [[giorno, minuti, fuso o '', tipo 'f' | 'm' | '']], days: [giorni senza ora], next: epoch ms di "next wipe" o 0, bp: regola sui progetti }
export function declared(desc, now = NOW) {
  // Gli a capo arrivano scritti per esteso (barra rovesciata e n), a volte resta solo la n attaccata alla parola dopo.
  // Si divide anche a fine frase, così giorno e ora di frasi diverse non si mescolano.
  const lines = String(desc || '').replace(/\x5c[nrt]/g, '\n').replace(/(?<=[.!?:)])n(?=[\p{Lu}•➣—-])|n(?=[•➣])/gu, '\n').split(/[\n\r]+|(?<=[.!?])\s+/).map(x => x.trim()).filter(Boolean);
  const slots = [], days = new Set();
  let next = 0, head = 0;
  for (const line of lines) {
    const wipe = /wipe|вайп/i.test(line);
    // sotto un titolo come "Wipe Schedule:" contano le due righe dopo, se parlano della mappa
    const sub = !wipe && head > 0 && /\bmap\b|карт/i.test(line);
    head = wipe ? 2 : head - 1;
    if (!wipe && !sub) continue;
    const nx = line.match(/next\s*(?:full\s*|map\s*)?wipe\D{0,12}(\d{1,2})[\/.](\d{1,2})(?:[\/.]\d{2,4})?\D{0,6}(\d{1,2}):(\d{2})(.{0,12})/i);
    if (nx) {
      const tz = tzOf(nx[5]);
      let [d, mo] = [+nx[1], +nx[2]];
      if (mo > 12 && d <= 12) [d, mo] = [mo, d];
      if (tz && mo >= 1 && mo <= 12 && d >= 1 && d <= 31 && +nx[3] < 24 && +nx[4] < 60) {
        const y = parts(now, tz).y;
        const t = [y, y + 1].map(yy => at(yy, mo, d, +nx[3], +nx[4], tz)).find(t => t > now - D && t < now + 60 * D);
        if (t) { next = t; const p = parts(t, tz); slots.push([p.wd, p.h * 60 + p.mi, tz, lineType(line.slice(nx.index))]); }
      }
      continue;
    }
    if (/\bmonth|\b1st\b|\bfirst\b|bi-?weekly|every (2|two|other)\b|fortnight|месяц|перв|кажд\S* (2|две|два)|2 недел/i.test(line)) continue;
    if ((/\b(bps?|blueprints?|recipes?)\b|чертеж|рецепт/i.test(line)) && !/\bmap\b|карт|full|глобал/i.test(line)) continue;
    const ds = lineDays(line);
    if (!ds.length) continue;
    const ts = lineTimes(line);
    if (!ts.length) { for (const d of ds) days.add(d); continue; }
    let [m, tz] = ts.find(t => t[1]) || ts[0];
    if (!tz) tz = tzOf(line) || (/[Ѐ-ӿ]/.test(line) ? 'ru' : '');
    for (const d of ds) if (!slots.some(s => s[0] === d && s[1] === m && s[2] === tz)) slots.push([d, m, tz, lineType(line)]);
  }
  for (const s of slots) days.delete(s[0]);
  return { slots: slots.slice(0, 7), days: [...days], next, bp: bpPolicy(lines.join('\n')) };
}
// Quello che la descrizione dichiara, pronto per predict come i server di known.json. Se il fuso non è scritto
// si prova con quelli più comuni e si tiene quello che combacia con un wipe già visto. Se i wipe visti
// (force wipe esclusi) non combaciano con nessun orario dichiarato, la descrizione non si usa: vale lo storico.
function fromDesc(h) {
  if (!h.ds?.length) return null;
  const normal = h.w.map(w => w[0]).filter(b => !isForce(b) && b > NOW - 35 * D);
  const fits = (wd, m, tz) => normal.some(b => { const p = parts(b, tz); return p.wd === wd && Math.abs(p.h * 60 + p.mi - m) * MIN <= TOL; });
  const slots = [], seen = new Set();
  for (const [wd, m, z, ty] of h.ds) {
    const tz = z && z !== 'ru' ? z : (z ? ['Europe/Moscow', 'Europe/Berlin', 'Europe/London', 'UTC'] : ['Europe/Berlin', 'Europe/London', 'UTC', 'Europe/Moscow']).find(t => fits(wd, m, t)) || (z && !normal.length ? 'Europe/Moscow' : '');
    if (!tz) continue;
    // "17:00 МСК / 14:00 UTC" è lo stesso momento scritto due volte: se ne tiene uno
    const k = nextSlot([{ wd, m, tz }], NOW) % (7 * D);
    if (!seen.has(k)) { seen.add(k); slots.push({ wd, m, tz, ty: ty || '' }); }
  }
  if (!slots.length || (normal.length && !slots.some(s => fits(s.wd, s.m, s.tz)))) return null;
  return { slots, next: h.dn || 0, note: null };
}

/* ---------- tipo di wipe: full wipe o solo mappa ---------- */
// Steam non lo dice. Lo si ricava da quello che il server scrive sui progetti (BP) nel nome o nella descrizione:
// 'n' non si azzerano mai, 'f' si azzerano al force wipe (una volta al mese), 'x' non ci sono (tutto sbloccato),
// 'o' hanno un calendario loro che non sappiamo seguire, null non lo dice.
export function bpPolicy(text) {
  const s = String(text || '');
  if (/no\s*-?\s*(?:bp|blueprint)s?\s*-?\s*wipes?|(?:\bbp'?s?|\bblueprints?)\s*(?:wipes?|schedule)?\s*[:@–-]?\s*(?:will\s+)?(?:never|none)\b|(?:\bbp'?s?|\bblueprints?)\s+(?:will\s+)?never\s+wipe|(?:\bbp'?s?|\bblueprints?)\s+(?:are\s+|will\s+be\s+)?(?:kept|saved|persist|stay)|без вайпа чертеж|чертежи не вайп/i.test(s)) return 'n';
  if (/\bno\s*-?\s*(?:bp'?s|blueprints)\b|\bnobps?\b|\ball\s+(?:bp'?s|blueprints)\s+(?:are\s+)?unlocked|без чертеж/i.test(s)) return 'x';
  if (/(?:\bbp'?s?\b|\bblueprints?\b|\brecetas\b|\brecipes?\b)[^.\n]{0,40}(?:month|force|facepunch|first thursday|mensual|aylık)|wipes all blueprints|\bmap\s*(?:&|and|\+)\s*bp/i.test(s)) return 'f';
  if (/(?:\bbp'?s?|\bblueprints?)\s*wipes?|wipes?\s+blueprints|вайп\s+чертеж/i.test(s)) return 'o';
  return null;
}
// Il tipo scritto su una riga della descrizione: "Fullwipes every Thursday" o "Map wipes every Monday"
const lineType = s => /full\s*-?wipe|global\s*wipe|глобальн/i.test(s) ? 'f' : /map\s*-?wipes?|вайп\S*\s+карт/i.test(s) ? 'm' : '';
// Tipo del wipe che cade al momento t: 'f' full (mappa e progetti), 'm' solo mappa, null se non si sa.
// Vale prima lo slot dichiarato con il suo tipo, poi la regola sui progetti.
function wipeType(t, kd, bp) {
  if (!t) return null;
  const slots = kd?.slots || [];
  const sl = slots.find(s => { if (!s.ty || s.m == null) return false; const p = parts(t, s.tz); return p.wd === s.wd && Math.abs(p.h * 60 + p.mi - s.m) * MIN <= TOL; });
  if (sl?.ty === 'f') return 'f';
  // "map wipe" da solo non basta: è map wipe davvero solo se lo stesso server dichiara anche un full wipe a parte
  if (sl?.ty === 'm' && slots.some(s => s.ty === 'f')) return 'm';
  if (bp === 'n') return 'm';
  if (bp === 'f') return isForce(t) ? 'f' : 'm';
  return null;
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
    slots: k.slots.map(([wd, hm, tz]) => ({ wd, m: +hm.slice(0, 2) * 60 + +hm.slice(3, 5), tz: tz || 'Europe/Rome', ty: k.types?.[wd] || '' })),
    note: k.note || null, bp: k.bp || null,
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
    if (!name || JUNK.test(name) || TEST.test(name) || t.list.includes('^c')) continue;
    seen.set(ip + ':' + s.gameport, { ip, qp: +String(s.addr).split(':')[1] || 0, key: ip + ':' + s.gameport, name, t, players: t.cp ?? s.players ?? 0, max: t.mp ?? s.max_players ?? 0 });
  }

  // Versione del protocollo: quella della maggioranza dei server con giocatori è il gioco normale.
  // Chi ne ha un'altra (di solito il ramo di prova, più avanti) non è raggiungibile e si toglie.
  {
    const n = new Map();
    for (const s of seen.values()) if (s.players > 0 && s.t.v) n.set(s.t.v, (n.get(s.t.v) || 0) + 1);
    const top = [...n].sort((a, b) => b[1] - a[1])[0];
    if (top && top[1] >= 200) {
      let out = 0;
      for (const [k, s] of seen) if (s.t.v && s.t.v !== top[0]) { seen.delete(k); out++; }
      console.log('Versione del gioco: v' + top[0] + ', tolti', out, 'server con un\'altra versione');
    }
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
  const eu = cand.filter(s => s.t.eu || cont(s.ip) === 'EU' || EUNAME.test(s.name));
  const byName = eu.filter(s => !s.t.eu && cont(s.ip) !== 'EU');
  console.log('Server EU:', eu.length, '· riconosciuti solo dal nome:', byName.length, byName.slice(0, 8).map(s => s.name.slice(0, 40) + ' (' + (hist.geo[s.ip] || '?') + ', ' + s.players + ')').join(' | '));
  // quelli con giocatori rimasti fuori: i più pieni finiscono nel log, per vedere se manca qualcuno
  const outside = cand.filter(s => !eu.includes(s) && s.players > 0).sort((a, b) => b.players - a.players);
  console.log('Fuori Europa con giocatori:', outside.length, '·', outside.slice(0, 12).map(s => s.name.slice(0, 32) + ' (' + (hist.geo[s.ip] || '?') + ')').join(' | '));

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
        if (r) {
          h.u = webUrl(r.url); h.mi = webUrl(r.map_image_url); h.ut = NOW;
          const sz = Math.round(+r['world.size']); if (sz >= 1000 && sz <= 8000) h.sz = sz; else delete h.sz;
          // giorno e ora del wipe, se la descrizione li dichiara: ds orari, dd soli giorni, dn data del prossimo
          const dec = declared(Object.keys(r).filter(k => /^description_\d+$/.test(k)).sort((a, b) => a.slice(12) - b.slice(12)).map(k => r[k]).join(''));
          for (const [k, v] of [['ds', dec.slots], ['dd', dec.days]]) if (v.length) h[k] = v; else delete h[k];
          if (dec.next) h.dn = dec.next; else delete h.dn;
          if (dec.bp) h.bp = dec.bp; else delete h.bp;
        }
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
    // orario dichiarato: prima known.json, poi quello che il server scrive nella sua descrizione
    const kd = k || fromDesc(h);
    const p = predict(s.name, h.w, s.t, kd, NOW, h.dd);
    // progetti: vale prima il nome, poi known.json, poi la descrizione
    const pols = [bpPolicy(s.name), k?.bp, h.bp], bp = pols.find(x => x && x !== 'o') || (pols.includes('o') ? 'o' : null);
    // nel nome "FULLWIPED 06.12" dice che l'ultimo è stato un full wipe
    const lt = /full\s*-?wiped/i.test(s.name) ? 'f' : wipeType(s.t.born, kd, bp);
    out.push({
      n: s.name, c: s.key, cc: country(s.ip), g: s.t.ts || 0, r: rateOf(s.name), md: s.t.modded ? 1 : 0,
      p: s.players, m: s.max, q: s.t.qp || 0,
      lw: s.t.born ? Math.round(s.t.born / 1000) : null,
      nw: p.nw ? Math.round(p.nw / 1000) : null, cf: p.cf, sl: p.sl,
      ex, pk: peakNow, nh: h.w.length, no: k?.note || null, ac: accuracy(s.name, h.w, s.t, kd, h.dd),
      w: h.u || null, mp: h.mi || null, ms: h.sz || null,
      wt: wipeType(p.nw, kd, bp), lt, bp: bp === 'o' ? null : bp,
      hw: h.w.length > 1 ? h.w.slice(-5, -1).map(w => Math.round(w[0] / 1000)).reverse() : null,
    });
  }
  out.sort((a, b) => (a.nw ?? 9e12) - (b.nw ?? 9e12) || b.p - a.p);

  const data = { v: 1, u: Math.round(NOW / 1000), fw: Math.round(nextForce(NOW - 3 * H) / 1000), s: out };
  await writeFile(path.join(OUT, 'data.json'), JSON.stringify(data));
  await writeFile(path.join(OUT, 'history.json'), JSON.stringify(hist));
  console.log('Scritti', out.length, 'server in data.json');
}

// parte solo se lanciato da riga di comando: così le funzioni si possono importare per provarle
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(e => { console.error('ERRORE:', e.message); process.exit(1); });
