# Wipe Rust EU — note per Claude

Sito di Simone (e del suo duo Angelo) che mostra i prossimi wipe dei server Rust europei, con orari italiani. All'inizio erano solo duo e trio; ora ci sono tutti i limiti di gruppo (solo, duo, trio, quad, gruppi grandi).
Online su https://rust-wipe.vercel.app (Vercel, team "POCÓN Studio", piano Hobby). Tutta l'interfaccia è in italiano.

## Architettura

- `scripts/update.mjs` (Node 20, nessuna dipendenza): legge da Steam Web API (`IGameServersService/GetServerList`) la lista dei server, tiene quelli EU, aggiorna lo storico e scrive `data.json` + `history.json` nella cartella passata come argomento.
- `.github/workflows/update.yml`: gira ogni 30 minuti (minuti 7 e 37) e a mano. Legge `history.json` dal branch `data`, esegue lo script e **sovrascrive con force-push** il branch `data` (un solo commit, niente storia che cresce). Il secret `STEAM_API_KEY` è già impostato nel repo. Se manca, il job salta senza errori.
- `public/index.html`: tutto il sito in un file (HTML + CSS + JS, nessun build). Legge `/data.json`.
- `vercel.json`: `outputDirectory: public`, rewrite di `/data.json` verso `raw.githubusercontent.com/carusoprojects/rust-wipe/data/data.json`, deploy disattivati per il branch `data`. Quindi i dati nuovi **non** fanno ripartire il deploy; si fa deploy solo quando cambia `main`.
- `scripts/known.json`: server con orario dichiarato dal server stesso (regex sul nome, giorni 0=domenica, ora, fuso opzionale). Prevale sulle stime.

## Da dove vengono i dati

Tag del server Steam (campo `gametype`): `mpN` max giocatori, `cpN` giocatori online, `qpN` coda, `bornN` epoch secondi dell'ultimo wipe, `tsN` limite gruppo (1 = solo, 2 = duo, 3 = trio, 4 = quad; 8 è il valore di fabbrica, quello dei server ufficiali; molti mettono 16, 100, 300 o più per non avere limite, e qualcuno non manda il tag), `EU` regione, `modded`, `^w` settimanale.
Quali server entrano: lo script fa cinque richieste a Steam e le unisce (server con giocatori `\empty\1`, tag `EU`, `ts2`, `ts3`, lista completa), perché la lista completa arriva tagliata (10000 server al primo giro vero, il 7 dicembre 2026, quando in `data.json` sono entrati 822 server). Segue solo i server vivi: con giocatori, già in storico o in `known.json`. In `data.json` duo e trio entrano con almeno un giocatore (picco compreso), gli altri gruppi da 5 in su. Limiti per giro: 2500 IP da geolocalizzare e 1000 richieste A2S, partendo dai server più pieni; il resto al giro dopo. Il workflow ha 15 minuti di tempo massimo.

Geolocalizzazione IP con ip-api.com batch (gratis, max 100 IP per richiesta, ~15 richieste/min): decide se un server senza tag `EU` è in Europa e dà il paese di tutti, che serve al filtro del sito. Il risultato resta in cache in `history.json` (`geo`, formato `"EU:DE"`; le voci vecchie con il solo continente vengono ricercate).

Sito e mappa di ogni server: lo script interroga i server con A2S_RULES (query Source via UDP, porta presa dal campo `addr` di Steam) e legge le regole pubbliche `url` e `map_image_url`. In `history.json` restano in `u`, `mi` e `ut` (ultima richiesta): si richiede di nuovo dopo 6 ore o dopo un wipe. Si accettano solo indirizzi http/https. Con `NO_GEO=1` questo passo si salta.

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
`n` nome, `c` ip:porta per `client.connect`, `cc` paese (codice ISO a due lettere o null), `w` sito o Discord del server e `mp` immagine della mappa (indirizzi dichiarati dal server, o null), `g` limite gruppo (0 se il server non lo dichiara), `r` moltiplicatore dal nome (1 = vanilla), `md` modded, `p`/`m`/`q` giocatori/max/coda, `lw` ultimo wipe, `nw` prossimo wipe stimato (epoch s o null), `cf`, `sl` slot abituali `[giorno, minuti]` in ora italiana, `ex` media dei picchi degli ultimi wipe visti partire, `pk` picco del wipe attuale, `nh` wipe in storico, `no` nota da known.json.

## Provare in locale

```bash
# dati finti nel formato Steam (array di {addr, gameport, name, gametype, ...})
MOCK_FILE=servers.json NO_GEO=1 NOW=2026-12-07T03:00:00Z node scripts/update.mjs out
cp out/data.json public/data.json && (cd public && python3 -m http.server 8765)
```
Ricordarsi di **non** committare `public/data.json`: in produzione arriva dal rewrite.

## Stile del sito

Look da server browser di Rust: fondo scuro rugginoso `#1b1a16`, pannelli `#25231e`, testo color sabbia `#ece4d6`, rosso Rust `#cd412b` per il prossimo wipe, verde muschio `#93b04a` per le conferme, ambra `#d9a441` per avvisi. Font Roboto Condensed (Roboto Mono solo per il comando `client.connect`). Deve restare semplice da usare (richiesta esplicita di Simone) e funzionare bene sul telefono.
Simone vuole il sito pulito (pochi dettagli, testi corti) ma accattivante, perché è pubblico. Lo sfondo è un `<canvas id="world">` fisso disegnato dallo script in fondo a `index.html`: in cima la superficie dell'isola al tramonto con parallasse (montagne, tralicci con cavi, pale eoliche, fabbrica, torre radio con luce rossa, pini), poi scorrendo si scende nel terreno: radici, ossa e scheletri nel fango, sempre più buio, e in fondo alla pagina, sopra il piè di pagina, la luce della galleria della metro vista in sezione (piastrelle con la fascia verde, neon, binari, carrello da lavoro). La galleria in prospettiva di prima è stata tolta: a Simone non piaceva e ai lati si vedevano dei vuoti. Disegno originale, niente immagini di Facepunch (le foto del gioco che manda Simone servono solo da riferimento). Con "riduci movimento" resta fermo. Tenerlo leggero: paesaggio, mattonelle di terra (alte 900 px, a rotazione, preparate alla prima occorrenza) e galleria si disegnano una volta su canvas d'appoggio; a ogni frame si copiano solo le parti visibili e si stende il buio. Quando si ridisegna (`step`): a ogni frame con la galleria sullo schermo, per il trenino; circa 30 volte al secondo quando si vede qualcosa di animato (superficie, funghi, lanterne); altrove solo allo scroll.

Cose animate, chieste da Simone: le pale eoliche girano (torre e mozzo nel livello delle colline, pale disegnate a ogni frame da `L.turb`), le nuvole scorrono piano verso destra su due livelli ripetibili (`L.clouds`), i funghi pulsano su due livelli di luce sfasati, la lanterna della miniera tremola, e i neon della galleria sfarfallano a caso uno alla volta (`neon(i, t)`: la luce di ogni lampada si somma a ogni frame con `neonLayer`, la galleria è disegnata a luci spente). Con "riduci movimento" è tutto fermo e acceso.

Parallasse: nell'hero il mondo parte più lento della pagina e poi la raggiunge (`wy` in `draw`), così la superficie resta sullo schermo più a lungo e le schede le scorrono sopra; i livelli del paesaggio hanno fattori .12/.3/.55/1. Sottoterra deve restare leggera (parete di terra .14, oggetti .05): a Simone quella forte dava fastidio. Sottoterra ci sono solo cose di Rust: scheletri, casse, barili, armi, maschera e piastra di lamiera, felpa, resti di basi, e subito sotto la superficie un tratto di caverna con i funghi luminosi (la loro luce sta su un livello a parte, sopra il buio). Sul bordo sinistro sbuca l'imbocco di una galleria di miniera (`mine`): puntelli di legno, lanterna accesa, binario e minerale nella parete. L'ha chiesta Simone, deve vedersi appena. Niente attrezzi e niente nodi di minerale.

Galleria: la parete scorre di lato con lo scroll e il trenino passa da destra a sinistra in ciclo. A ogni passaggio cambia scena (`kind`, 5 a rotazione): 0 il giocatore con l'AK che salta sul carico e l'agguato alla porta (esce un nudo con l'arco, oppure quello col secchio blu e la doppietta, viene colpito, torna dentro carponi e richiude), 1 il nudo che spacca il barile con la pietra accanto a quello in tuta antiradiazioni, 2 e 3 l'inseguimento (il militare con l'M249 spara solo da metà galleria e la raffica gli scappa, il nudo lento si infila nella porta più a sinistra), 4 la pattuglia. I personaggi li disegna `player` (modelli in `o.kit`, armi in `o.arm`). Le luci (chiarore sopra la galleria, faro del treno) devono entrare e uscire piano dallo schermo, mai comparire di colpo.

Il sito ha una barra in alto (Wipe, Guida, Domande) e un piè di pagina con la guida per entrare, le domande frequenti e la nota "sito non ufficiale". Ogni scheda ha i link "Sito del server" (o Discord) e "Mappa" quando il server li dichiara. Il rosso pieno sta solo nel pannello del conto alla rovescia; il pallino rosso segna il prossimo orario nella timeline. I filtri sono sempre visibili sotto il pannello del prossimo wipe: gruppo (solo, duo, trio, quad, "5 o più" che comprende anche chi non dichiara il limite; le voci si creano dai dati; nelle schede da 5 a 99 si legge "Team max N", da 100 in su "Senza limite"), moltiplicatore (vanilla, modded 1x, 1.5x, 2x, 3x, 5x, 10x e oltre), paese, giocatori, server russi. Solo la barra dei giorni resta attaccata in alto mentre scorri. Le liste mostrano 60 schede alla volta, poi il bottone "Mostra altri" (`STEP`, `LIM`): i server possono essere migliaia.
Con la stella si seguono al massimo 3 server (`MAXF`), che compaiono in "I tuoi server" sopra i filtri e non dipendono dai filtri. I passaggi tra superficie, terra, galleria e piè di pagina sono in dissolvenza, senza bordi netti.
Nella vista di oggi, sopra gli orari in arrivo, c'è "Wipati da poco": i server wipati nelle ultime 12 ore (al massimo 4, poi il rimando alla scheda "Appena wipati" con le ultime 48 ore).

Anteprima social e icona: `public/og.jpg` (1200×630) e `public/icon.png` (180×180) si generano da `scripts/share/og.html` e `icon.html` con Chrome headless:
`chrome --headless=new --hide-scrollbars --virtual-time-budget=6000 --window-size=1200,630 --screenshot=og.png file:///.../scripts/share/og.html`, poi si converte in JPEG qualità 86 (il PNG pesa quasi 600 KB per via della grana). Se cambi il paesaggio in `index.html`, prima lancia `node scripts/share/sync.mjs`, che copia lo script dello sfondo in `og.html`.

## Idee aperte

- Aggiungere a `known.json` altri server con orario dichiarato (dalle descrizioni dei server o dai loro Discord).
- Le descrizioni che arrivano da A2S_RULES (`description_N`) spesso dichiarano giorno e ora del wipe: si potrebbero leggere per riempire `known.json` in automatico.
- Niente notifiche: Simone non le vuole.
