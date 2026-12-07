// Copia lo script dello sfondo da public/index.html dentro og.html,
// così l'anteprima social mostra lo stesso paesaggio del sito.
// Uso: node scripts/share/sync.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const site = readFileSync(path.join(here, '../../public/index.html'), 'utf8');
const from = site.lastIndexOf('<script>'), to = site.lastIndexOf('</script>');
if (from < 0 || !site.slice(from, to).includes('getElementById("world")')) throw new Error('Script dello sfondo non trovato in index.html');
const world = site.slice(from, to + '</script>'.length);

const file = path.join(here, 'og.html');
const og = readFileSync(file, 'utf8');
const a = og.indexOf('<!-- sfondo:inizio'), b = og.indexOf('<!-- sfondo:fine -->');
if (a < 0 || b < 0) throw new Error('Segnaposto mancanti in og.html');
const head = og.slice(0, og.indexOf('-->', a) + 3);
writeFileSync(file, head + '\n' + world + '\n' + og.slice(b));
console.log('Sfondo copiato in og.html');
