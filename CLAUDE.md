# Wipe Rust EU — note per Claude

Sito di Simone (e del suo duo Angelo) che mostra i prossimi wipe dei server Rust europei **duo e trio**, con orari italiani.
Online su https://rust-wipe.vercel.app (Vercel, team "POCÓN Studio", piano Hobby). Tutta l'interfaccia è in italiano.

## Architettura

- `scripts/update.mjs` (Node 20, nessuna dipendenza): legge da Steam Web API (`IGameServersService/GetServerList`, filtri `\appid\252490\gametype\ts2` e `ts3`) la lista dei server, tiene quelli EU, aggiorna lo storico e scrive `data.json` + `history.json` nella cartella passata come argomento.
- `.github/workflows/update.yml`: gira ogni 30 minuti (minuti 7 e 37) e a mano. Legge `history.json` dal branch `data`, esegue lo script e **sovrascrive con force-push** il branch `data` (un solo commit, niente storia che cresce). Il secret `STEAM_API_KEY` è già impostato nel repo. Se manca, il job salta senza errori.
- `public/index.html`: tutto il sito in un file (HTML + CSS + JS, nessun build). Legge `/data.json`.
- `vercel.json`: `outputDirectory: public`, rewrite di `/data.json` verso `raw.githubusercontent.com/carusoprojects/rust-wipe/data/data.json`, deploy disattivati per il branch `data`. Quindi i dati nuovi **non** fanno ripartire il deploy; si fa deploy solo quando cambia `main`.
- `scripts/known.json`: server con orario dichiarato dal server stesso (regex sul nome, giorni 0=domenica, ora, fuso opzionale). Prevale sulle stime.

## Da dove vengono i dati

Tag del server Steam (campo `gametype`): `mpN` max giocatori, `cpN` giocatori online, `qpN` coda, `bornN` epoch secondi dell'ultimo wipe, `tsN` limite gruppo (2 = duo, 3 = trio), `EU` regione, `modded`, `^w` settimanale.
Server senza tag `EU`: geolocalizzazione IP con ip-api.com batch (gratis, max 100 IP per richiesta, ~15 richieste/min). Il risultato resta in cache in `history.json` (`geo`).

**Non usare Rustalyzer** come fonte automatica: i suoi termini vietano scraping e strumenti automatici. L'API di BattleMetrics ora è a pagamento.

## Stima del prossimo wipe (`predict` in update.mjs)

1. Server in `known.json`: prossimo slot dichiarato.
2. Intervallo mediano > 20 giorni: mensile, quindi il force wipe.
3. Intervallo tra 8,5 e 20 giorni: ogni N settimane dall'ultimo wipe.
4. Altrimenti slot settimanali (giorno + ora in ora italiana) ricavati dai wipe degli ultimi 35 giorni, **escluso il force wipe**. Con un solo wipe visto usa anche i giorni scritti nel nome (Mondays, Wed/Sat, ПН, ЧТ…).
5. Nome con "Monthly": force wipe.
6. Il risultato non va mai oltre il prossimo force wipe (primo giovedì del mese, 20:00 ora italiana).

`cf` (affidabilità): `dichiarato`, `storico` (≥2 wipe visti), `stima`, `force`, `mensile`, `giorno` (solo il giorno dal nome).

## Formato di data.json

`{ v, u (aggiornato, epoch s), fw (prossimo force wipe), s: [server] }`. Per ogni server:
`n` nome, `c` ip:porta per `client.connect`, `g` limite gruppo, `r` moltiplicatore dal nome (1 = vanilla), `md` modded, `p`/`m`/`q` giocatori/max/coda, `lw` ultimo wipe, `nw` prossimo wipe stimato (epoch s o null), `cf`, `sl` slot abituali `[giorno, minuti]` in ora italiana, `ex` media dei picchi degli ultimi wipe visti partire, `pk` picco del wipe attuale, `nh` wipe in storico, `no` nota da known.json.

## Provare in locale

```bash
# dati finti nel formato Steam (array di {addr, gameport, name, gametype, ...})
MOCK_FILE=servers.json NO_GEO=1 NOW=2026-12-07T03:00:00Z node scripts/update.mjs out
cp out/data.json public/data.json && (cd public && python3 -m http.server 8765)
```
Ricordarsi di **non** committare `public/data.json`: in produzione arriva dal rewrite.

## Stile del sito

Look da server browser di Rust: fondo scuro rugginoso `#1b1a16`, pannelli `#25231e`, testo color sabbia `#ece4d6`, rosso Rust `#cd412b` per il prossimo wipe, verde muschio `#93b04a` per le conferme, ambra `#d9a441` per avvisi. Font Roboto Condensed (Roboto Mono solo per il comando `client.connect`). Deve restare semplice da usare (richiesta esplicita di Simone) e funzionare bene sul telefono.
Simone vuole il sito pulito (pochi dettagli, testi corti) ma accattivante, perché è pubblico. Lo sfondo è un `<canvas id="world">` fisso disegnato dallo script in fondo a `index.html`: in cima la superficie dell'isola al tramonto con parallasse (montagne, tralicci con cavi, pale eoliche, fabbrica, torre radio con luce rossa, pini), scendendo la terra e poi una galleria della metro in prospettiva (piastrelle, binari, neon) in cui si avanza scorrendo la lista. Disegno originale, niente immagini di Facepunch. Con "riduci movimento" resta fermo. Costa circa 2 ms a frame (la galleria si disegna su un canvas a risoluzione ridotta, 0,55 sul telefono): tenerlo leggero (niente animazioni continue, si ridisegna solo allo scroll). Il rosso pieno sta solo nel pannello del conto alla rovescia; il pallino rosso segna il prossimo orario nella timeline. I filtri stanno chiusi dietro il pulsante "Filtri".

Anteprima social e icona: `public/og.png` (1200×630) e `public/icon.png` (180×180) si generano da `scripts/share/og.html` e `icon.html` con Chrome headless:
`chrome --headless=new --hide-scrollbars --virtual-time-budget=6000 --window-size=1200,630 --screenshot=public/og.png file:///.../scripts/share/og.html`. Se cambi il paesaggio in `index.html`, copialo anche in `og.html`.

## Idee aperte

- Aggiungere a `known.json` altri server con orario dichiarato (dalle descrizioni dei server o dai loro Discord).
- Niente notifiche: Simone non le vuole.
