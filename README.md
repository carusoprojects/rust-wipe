# Wipe Rust EU

Sito che mostra i prossimi wipe dei server Rust europei, con orari italiani: solo, duo, trio, quad e gruppi grandi.
Si aggiorna da solo ogni 15 minuti.

## Come funziona

1. Ogni 15 minuti GitHub Actions esegue `scripts/update.mjs`. Ogni giro, alla fine, aspetta e avvia il successivo, perché l'orario pianificato di GitHub salta molti giri.
2. Lo script legge da Steam la lista ufficiale dei server Rust e tiene quelli in Europa che hanno giocatori.
3. Ogni server comunica l'ora del suo ultimo wipe. Lo script la salva nello storico e da lì stima il prossimo wipe.
4. I dati (`data.json` e `history.json`) finiscono sul branch `data`, che viene sovrascritto a ogni giro.
5. Il sito su Vercel (`public/index.html`) legge `data.json` da quel branch.

Le stime migliorano dopo una o due settimane di storico. Per alcuni server conosciuti l'orario dichiarato è già in `scripts/known.json`.

## Messa in funzione (una volta sola)

### 1. Chiave Steam

1. Vai su https://steamcommunity.com/dev/apikey ed entra con il tuo account Steam.
2. Come dominio scrivi qualsiasi cosa, ad esempio `rust-wipe`.
3. Copia la chiave.

### 2. Secret su GitHub

1. Nel repo apri **Settings → Secrets and variables → Actions**.
2. **New repository secret**: nome `STEAM_API_KEY`, valore la chiave di Steam.
3. Apri **Actions → Aggiorna dati wipe → Run workflow** per il primo giro. Dopo un paio di minuti deve diventare verde.

### 3. Vercel

1. Su https://vercel.com: **Add New → Project** e importa `rust-wipe`.
2. Lascia tutto com'è e premi **Deploy**.

Fine. Il sito si aggiorna da solo e non devi più toccarlo.

## Aggiungere un server con orario noto

In `scripts/known.json` aggiungi una riga con un pezzo del nome (regex), i giorni (0 = domenica, 1 = lunedì…) e l'ora:

```json
{ "rx": "NomeServer.*Duo", "slots": [[2, "14:00"], [6, "17:00"]], "note": "Martedì mappa, sabato completo" }
```

Il terzo valore opzionale è il fuso orario (`"Europe/London"`, `"UTC"`); se manca è l'ora italiana.

## Se qualcosa non va

- **Il sito dice che i dati sono fermi**: controlla in **Actions** che il job sia verde. Se è rosso, apri l'ultimo giro e leggi l'errore (di solito è la chiave Steam).
- **Vuoi fermare gli aggiornamenti**: in **Actions** annulla il giro in corso. Per farli ripartire, **Run workflow**.
- **GitHub sospende i job pianificati** nei repo senza attività per 60 giorni: ti arriva una mail, basta riattivarli da **Actions**.

## Provare in locale

```bash
MOCK_FILE=servers.json NO_GEO=1 node scripts/update.mjs out
```

`servers.json` è un array nel formato della risposta Steam (`addr`, `gameport`, `name`, `gametype`…).
