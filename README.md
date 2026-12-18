# Pokémon: Guerra delle Isole — server online (v1.79)

Server per guerre private tra amici: i giocatori veri occupano gli
slot delle fazioni, gli NPC riempiono i posti liberi.

## Prima cosa da capire: MongoDB da solo non basta
**MongoDB Atlas è solo il database** (dove i dati restano salvati).
Il gioco online ha bisogno anche di un **server Node acceso** che
risponde ai telefoni. La combinazione gratuita consigliata è:

- **MongoDB Atlas (gratis, piano M0)** → salva le guerre per sempre
- **Render (gratis, piano free)** → fa girare questo server Node

Perché servono entrambi: su Render gratuito il disco non è
permanente, quindi un file JSON si perderebbe a ogni riavvio.
Con Atlas i dati stanno fuori e sopravvivono.

## Guida passo passo (gratis)

### 1) Crea il database su MongoDB Atlas
1. Vai su **mongodb.com/cloud/atlas** e crea un account gratuito.
2. Crea un cluster **M0 Free** (regione europea, es. Frankfurt).
3. **Database Access** → crea un utente con password (segnatela).
4. **Network Access** → aggiungi IP `0.0.0.0/0`
   (significa "accetta connessioni da ovunque": serve perché Render
   gratuito non ha un IP fisso. La password protegge comunque il DB;
   usa una password lunga e unica).
5. **Connect → Drivers** → copia la stringa di connessione, tipo:
   `mongodb+srv://UTENTE:PASSWORD@cluster0.xxxx.mongodb.net/`
   Sostituisci UTENTE e PASSWORD con i tuoi.

### 2) Metti il server su Render
1. Carica questa cartella (`online-server`) in un repository
   **GitHub** (anche privato).
2. Vai su **render.com**, account gratuito → **New → Web Service** →
   collega il repository.
3. Impostazioni:
   - Runtime: **Node**
   - Build Command: `npm install --omit=dev`
   - Start Command: `node server.js`
   - Plan: **Free**
   (oppure usa **New → Blueprint**: il file `render.yaml` incluso
   imposta già tutto)
4. In **Environment** aggiungi le variabili:
   - `MONGODB_URI` = la stringa di Atlas del punto 1
   - `ADMIN_KEY` = una parola segreta a tua scelta
     (protegge l'avanzamento manuale dei giorni)
5. Deploy. **Importante:** il servizio Render deve chiamarsi
   esattamente **`guerra-delle-isole-online`** (come in
   `render.yaml`): l'app usa di default, nascosto all'utente,
   `https://guerra-delle-isole-online.onrender.com`.
   Se Render assegna un nome diverso (es. con un suffisso perché
   il nome è già preso), l'app non troverà il server: in quel
   caso va aggiornato il default nell'app.
6. Verifica: apri
   `https://guerra-delle-isole-online.onrender.com/health`
   nel browser. Deve rispondere
   `{"ok":true,...,"storage":"mongodb"}`.
   Se leggi `"storage":"json"`, la variabile `MONGODB_URI` non è
   stata impostata bene: MongoDB Atlas è il percorso principale,
   il JSON locale è solo un fallback per prove senza account.

### 3) Nel gioco
Schermata titolo → **🌐 Guerra online**. Nessun URL da incollare:
il server è già impostato nell'app. Inserisci **nickname** e
**PIN**, poi **Crea guerra** (ricevi il codice invito da
condividere) oppure **Entra nella guerra** con il codice di un
amico. Fazione e starter online sono separati dall'offline.

## ⚠️ Il caveat del piano gratuito Render: "dorme"
Dopo circa 15 minuti senza richieste, Render free **spegne** il
server. La prima richiesta dopo il sonno ci mette **circa un
minuto** a rispondere (il gioco può dare errore: riprova dopo
qualche secondo). Non si perde nulla:
- i dati sono su Atlas, non sul disco di Render;
- i giorni di guerra scaduti mentre dormiva vengono **recuperati
  automaticamente** alla prima richiesta (simulazione NPC inclusa).

Per un gruppo di amici che gioca una volta al giorno va benissimo.
Se un domani vuoi zero attese: Render a pagamento (~7 $/mese) o un
VPS economico (~4-6 €/mese) con Docker (file inclusi).

## Alternative (perché non le usiamo ora)
- **Supabase** (gratis): è Postgres, non MongoDB: servirebbe
  riscrivere l'adapter di storage in SQL. Fattibile in futuro.
- **Cloudflare Workers + D1/KV** (gratis): non gira Node classico,
  niente timer in background: servirebbe riscrivere il server.
- **PC di casa + Cloudflare Tunnel** (gratis): funziona finché il
  PC resta acceso; in quel caso puoi anche restare col file JSON.

## Avvio locale (prova senza account)
```bash
node server.js            # JSON locale, http://localhost:8787
npm test                  # test server + adapter MongoDB (mock)
```
L'app punta di default al server Render: l'avvio locale serve per
test e sviluppo (i test e2e iniettano l'URL locale senza mostrarlo
all'utente). Senza `MONGODB_URI` il server usa il file JSON locale
e non serve installare niente.
Con Atlas anche da locale: `MONGODB_URI="mongodb+srv://..." npm start`
(dopo `npm install` una volta).

## Come funziona il gioco online
- **URL nascosto (v1.55):** l'app usa di default
  `https://guerra-delle-isole-online.onrender.com`; nessun campo
  URL è mostrato. Accesso con nickname + PIN: crea una partita
  oppure entra in una esistente tramite codice invito.
- **Cap dungeon (v1.55):** in dungeon ogni giocatore vede e può
  incontrare al massimo **4 giocatori in totale**: sé stesso,
  **1 alleato** e **2 nemici** (i più vicini, selezione stabile
  lato server; coordinate degli altri non esposte, PvP solo tra
  giocatori reciprocamente visibili). Presenze in hub, classifica
  e chat restano complete.
- Crei una **guerra privata** e ricevi un **codice invito**.
- Ogni giocatore entra con codice, nickname e PIN, poi sceglie la
  fazione: occupa uno dei 4 slot della fazione (il capo resta NPC).
  Slot liberi = NPC simulati dal server ogni giorno.
- Guerra da **30 giornate reali** (default 24h l'una): il server
  avanza i giorni da solo, anche recuperando quelli persi nel sonno.
- Punti del client come **transazioni idempotenti** con tetti
  anti-cheat per fonte/giorno; duplicati e giorni sbagliati respinti.
- **Squadre fantasma**: boss intermedi e torneo degli altri usano
  la tua vera squadra, controllata dall'IA (PvP asincrono).
- Account = nickname + PIN, nessuna email.
- Nel gioco, **offline e online hanno salvataggi separati**: la
  partita offline non viene mai toccata dalla guerra online.

## Novità v1.40
Hosting invariato (Render + MongoDB Atlas, o JSON locale): cambia
solo il server, le guerre già salvate vengono migrate da sole alla
prima lettura (account vecchi, impostazioni di default).

### Flusso di ingresso in due tempi
- Il **creatore** crea la guerra con nickname+PIN e impostazioni:
  riceve subito il token ma **nessuno slot**; sceglie la fazione
  dopo, come tutti. Stesso per chi entra con il codice invito
  senza fazione: account "in attesa" (può vedere stato e sync, ma
  punti/chat/PvP/fine giornata rispondono `409 scegli-fazione`).
- `POST /wars/:id/choose-faction` assegna uno slot libero della
  fazione scelta (409 se piena o se hai già un'altra fazione;
  ripetere la stessa scelta è innocuo). Il vecchio ingresso in un
  colpo solo (join con `faction`) continua a funzionare.
- Nickname+PIN già noti = recupero dello stesso account e slot.

### Impostazioni, timer dungeon e scadenza giornata
- `settings`: `dungeonMinutes` 5/10/15 (default 10, timer del
  dungeon) e `dayDeadlineHours` 2/6/12/24 (default 24, durata
  massima di una giornata). Lo stato espone anche `dungeonSeed`
  (layout dungeon uguale per tutti), `serverNow` e `dayEndsAt`.
- Solo il creatore può modificarle (`POST /wars/:id/settings`): la
  modifica resta in `pendingSettings` e **vale dal giorno dopo**,
  mai a giornata in corso.
- La giornata avanza in due modi: quando **tutti i giocatori veri**
  dichiarano fine giornata (`POST /wars/:id/day/finish`), oppure
  alla **scadenza** (`dayEndsAt`), anche recuperando più giorni
  persi mentre il server dormiva. In entrambi i casi gli NPC
  vengono simulati, le `pendingSettings` applicate e i "finito"
  azzerati; al giorno 30 la guerra si chiude.

### Presenza e sync
- Il client chiama `POST /wars/:id/sync` con la sua presenza
  (schermata, ed eventuale posizione nel dungeon: giorno, tema,
  piano, x, y) e riceve stato completo, messaggi chat nuovi e
  l'eventuale sfida/battaglia PvP in corso. Nello stato, `players`
  elenca i giocatori veri con online (visto negli ultimi 25s),
  finito e presenza.

### Chat
- Tre canali: **fazione**, **alleanza** e **globale**. Il canale
  vero è derivato dal server dalla tua fazione/alleanza, quindi
  non si può leggere la chat avversaria. Messaggi max 300
  caratteri, 1 ogni 1,5 secondi a giocatore, ultimi 200 per canale.

### PvP sincrono nel dungeon
- Se due giocatori di **alleanze opposte** sono nello stesso
  dungeon (stesso giorno, tema e piano) a distanza 1, uno può
  sfidare l'altro. La sfida scade dopo 45 secondi (nessun malus,
  cooldown 2 minuti tra i due).
- **Rifiutare costa**: −15 punti a chi rifiuta, +10 allo sfidante,
  cooldown 10 minuti. Accettando parte una battaglia a turni con
  le squadre vere (oggetto Pokémon completo `full` incluso): le
  azioni restano nascoste finché entrambi non hanno scelto,
  l'host (sfidante) invia lo snapshot di fine turno.
- Vittoria **+40**, sconfitta **−20** (fonte `pvp`, tetto
  giornaliero 160 che include questi accrediti). Resa possibile
  in ogni momento; se l'avversario sparisce o non sceglie per più
  di 90 secondi puoi reclamare la vittoria per timeout.
- Le squadre fantasma restano per boss e torneo; il PvP sincrono
  è in più, quando ci si incontra davvero nel dungeon.

## Variabili d'ambiente
`PORT` · `MONGODB_URI` (Atlas; se assente: JSON locale) ·
`MONGODB_DB` (default `guerra_isole`) · `DATA_FILE` (solo JSON) ·
`ADMIN_KEY` (impostala sempre online).

## API
- `GET /health` → `{ok, wars, version:"1.41", storage}`
- `POST /wars {name, settings:{dungeonMinutes,dayDeadlineHours}, nickname, pin}`
  → `{warId, invite, token, creator:true, slotId:null, state}`
  (senza nickname/pin: niente token, come in v1.39)
- `POST /wars/join {invite, nickname, pin}` → account in attesa
  `{warId, token, slotId:null|esistente, recovered, state}`;
  con `faction` assegna subito lo slot (v1.39)
- `POST /wars/:id/choose-faction {faction}` (Bearer) → `{slotId, state}`
- `POST /wars/:id/settings {settings}` (Bearer, solo creatore)
  → `{settings, pendingSettings, state}`
- `POST /wars/:id/sync {presence:{screen,dungeon}, chatSince}` (Bearer)
  → `{serverNow, state, chat, pvp:{challenge, battle}}`
- `POST /wars/:id/day/finish` (Bearer) → `{finished, advanced, state}`
- `POST /wars/:id/chat {channel:"fazione"|"alleanza"|"globale", text}`
  e `GET /wars/:id/chat?since=` (Bearer)
- `GET /wars/:id/state` · `GET /wars/:id/ghosts?alliance=&faction=`
- `POST /wars/:id/points {transactions:[{key,delta,source,day}]}` (Bearer)
- `POST /wars/:id/team {team:[{sp,level,moves,ability,held,shiny,full}]}`
  (Bearer; `full` = Pokémon completo, max 20000 caratteri JSON)
- `POST /wars/:id/pvp/challenge {targetSlotId}` ·
  `POST /wars/:id/pvp/respond {challengeId, accept}` ·
  `POST /wars/:id/pvp/action {battleId, turn, action}` ·
  `POST /wars/:id/pvp/snapshot {battleId, turn, state}` (host) ·
  `POST /wars/:id/pvp/finish {battleId, winnerSlotId, reason}` ·
  `POST /wars/:id/pvp/claim-timeout {battleId}` (Bearer)
- `POST /wars/:id/advance` (header `X-Admin-Key` se impostata)

## Limiti onesti
- Il gameplay resta locale: il server valida i punti (tetti e
  idempotenza) ma non rigioca le battaglie; nel PvP sincrono fa da
  arbitro di azioni/snapshot e accredita lui i punti. Tra amici
  fidati va bene; per una classifica pubblica servirebbe
  validazione completa.
- Presenza, chat e PvP passano dalla sync (polling), non da
  websocket: qualche secondo di latenza è normale.
- Una sola istanza server (niente scaling orizzontale): più che
  abbastanza per guerre tra amici.
- Fan game con asset Nintendo/Game Freak: uso personale, non
  pubblicazione commerciale.

## Novità v1.41
- NPC competitivi: stessa curva del client (base 48+2,5/giorno,
  skill^1,25, capo 0,5, imprese per i forti, rimonta alleanza,
  catch-up naturale se un umano viaggia molto più veloce del
  miglior NPC). Top NPC ~99 pt/giorno a inizio guerra.

## Novità v1.55
- **Lobby**: la guerra creata resta in attesa; i giocatori entrano col
  codice e scelgono fazione/starter. Giornata 1 e timer partono solo
  quando il creatore preme **Avvia guerra** nell'app (può avviare
  anche da solo). Guerre già avviate restano avviate.
- **Avanzamento automatico**: quando tutti i giocatori umani finiscono
  la giornata (uscita, ritirata, sconfitta, Fine giornata o timer
  dungeon scaduto), il server avanza subito alla giornata successiva
  senza aspettare la scadenza.
- **Spawn dungeon casuali**: ogni giocatore entra in un punto diverso
  della mappa condivisa, persistito per la giornata. Resta il cap di
  visibilità: massimo 1 alleato + 2 nemici per giocatore.
- **Notifiche chat in-app**: badge non letti e avviso a schermo per
  nuovi messaggi fazione/alleanza/globale (disattivabili in
  Impostazioni). Niente notifiche Android di sistema: la WebView non
  ha un canale push affidabile senza servizi esterni.
- **Aggiornamenti in-app**: Impostazioni → Controlla aggiornamenti
  interroga `GET /version`. Per pubblicare una nuova versione imposta
  su Render (Environment): `LATEST_APK_VERSION` (es. `1.56`),
  `LATEST_APK_URL` (link diretto al file APK) e facoltativamente
  `LATEST_APK_NOTES`. L'app mostra note e pulsante Scarica/installa;
  Android chiede comunque conferma d'installazione. Senza
  `LATEST_APK_URL` nessun download viene offerto.

## Novità v1.62
- **Stanze dungeon parallele**: massimo 4 giocatori reali
  contemporaneamente per istanza dello stesso dungeon giornaliero
  (stessa mappa/seed, fog personale); più giocatori ammessi in
  guerra. Assegnazione server stabile per giornata e bilanciata
  (idealmente 2 Aurora + 2 Crepuscolo; il quinto apre la Stanza 2),
  rientro stesso giorno nella stessa stanza. Presenza, bussola e
  PvP solo nella stessa stanza; cap visivo 1 alleato + 2 nemici,
  lobby, classifica e chat di guerra invariati. L'app mostra
  Stanza N e giocatori presenti x/4.

## Novità v1.63
- **Versione web iPhone cross-play**: stesso identico client
  dell'APK servito a **/play** (alias /iphone e /), motore e
  sprite 100% (sul web gli sprite PokeAPI arrivano dalla CDN,
  stessi file dell'APK). Safari iPhone: layout touch, safe-area,
  meta PWA + manifest + icona, Aggiungi alla schermata Home per
  schermo intero. Salvataggio localStorage del browser separato.
  Online stesso server: nickname/PIN/codice, stanze dungeon max 4,
  chat, classifica, marker e PvP con gli Android. Aggiornamento
  web = ricarica pagina (no-cache); APK invariato con download
  nativo. `public/play.html` va caricato nel repo insieme a
  server.js/package.json.

## Novità v1.64
- **Partite pubbliche**: alla creazione scelta Pubblica/Privata
  (default Privata). `GET /wars/public` elenca solo le pubbliche
  in lobby o in corso (nome, creatore, giocatori reali, stato/
  giorno, timer dungeon, scadenza giornata, posti e fazioni
  libere; mai codice invito o dati account).
  `POST /wars/join-public {warId, nickname, pin}` entra senza
  codice solo se pubblica, non finita e non piena (72 posti);
  le private non sono mai in lista e restano solo con codice.
  Lobby e Avvia guerra del creatore invariati, late join coerente.
  Rate limit dedicato lista/join pubbliche.
- **Scadenze giornata brevi**: 10 minuti, 20 minuti, 1 ora oltre
  a 2/6/12/24 ore, in creazione e nella modifica del creatore
  (vale dal prossimo giorno se la guerra è avviata). Countdown
  in hub/lobby; avanzamento automatico quando tutti finiscono
  invariato. Web iPhone /play aggiornato allo stesso client.

## Novità v1.65

- Dungeon in primo piano senza scroll dopo ogni azione (entrambi i
  modi): mappa protagonista, informazioni compatte sotto in
  pannello interno, controlli touch sticky sempre visibili,
  header/nav ridotti in esplorazione.
- Comunella/co-op alleati online: invito con accetta/rifiuta,
  stessa stanza dungeon (max 4), spawn vicini, fog condivisa solo
  tra compagni, marker/bussola prioritari, chat gruppo, compagno
  vicino che aiuta in battaglia doppia con la sua squadra reale.
  Bottino/EXP non duplicati: il compagno riceve +5 pt aiuto una
  volta per battaglia (cap giornaliero). Scioglimento libero.

## Novità v1.66

- Fix mappa dungeon schiacciata in colonna verticale: stile grid
  fuso correttamente (colonne/righe del dungeon, aspect-ratio,
  tile quadrate, larghezza piena telefono), controlli sotto.
- Icone Squadra 👥 e Zaino 🎒 ai lati delle frecce D-pad,
  sempre visibili in dungeon in entrambi i modi; ritorno alla
  mappa senza reset del dungeon.

## Novità v1.67

- Dungeon a tutto schermo (entrambi i modi): camera zoom centrata sul giocatore che riempie lo spazio disponibile senza deformare le caselle quadrate, pulsante Intera/Zoom per vedere tutta la mappa.
- Rimossa la card informativa sotto la mappa: resta solo l'header essenziale con nome dungeon, piano, giorno ed esplorazione. Controlli Squadra/frecce/Zaino/Legenda/Ritirati sempre visibili, niente scroll.

## Novità v1.68

- Zoom dungeon ridotto a misura intermedia dopo lo screenshot Foresta Antica: caselle target 48-56px su telefoni 360-430px, più contesto intorno al giocatore e mappa che riempie l'area senza tile giganti. Toggle Intera/Zoom e controlli Squadra/frecce/Zaino invariati.

## Novità v1.69

- Allenatori statici coerenti: nome, classe, dialogo e pronome dello stesso genere (anche salvataggi esistenti). Sfida obbligatoria una volta avvistati, senza pedaggio né rinvio; squadra segreta con solo numero di Pokémon e stemma alleanza ben visibile. Colosso invariato e aggirabile.

## Novità v1.70

- Niente bonus gratuiti EsploraKit: ricarica base del livello posseduto, potenziamenti da comprare in negozio con livelli/prezzi/contenuti chiari. Mentine più rare (25% di restare Mentina quando trovate, max 2 trovate per guerra, via dal mercante, 45.000 ₽). Descrizione effetto per tutte le 938 mosse, MT nello Zaino incluse.

## Novità v1.71

- Lotta doppia canonica: se il bersaglio singolo scelto è già esausto prima dell'esecuzione, la mossa si reindirizza sull'altro avversario attivo (regole alleato per classe), con log esplicito; fallisce solo senza bersagli validi. Area/campo/sé invariati.

## Novità v1.72

- Guerra e Statistiche: una sola barra alleanze, sotto contributo della tua fazione (punti, % alleanza/guerra, roster con quote, tuo rango interno, andamento e distacchi).
- Negozio: EsploraKit compatto con tabella livelli espandibile; Condividi Esperienza in una sola scheda acquistabile.
- Mercato ridimensionato: max 2 offerte/giorno, solo forme base Comuni/Non comuni ordinarie (IV 5-18, natura neutra, abilità base), prezzo 3,2x valore + tassa comodità; niente rari/epici/Alfa/cromatici/Paradosso/ristretti. Comprare non dà punti, fiducia o Pokédex catturato.
- Cattura premiata: punti esistenti con tetto 35/giorno, Pokédex catturato vero, fiducia capo max +2/giorno e +12/guerra, 2 IV a 25-31 e 50% natura adatta al ruolo.

## Novità v1.73

- Rimossi le schede/descrizioni "Regole v1.12/v1.13..." da Guerra e Statistiche e dall'UI giocatore.
- Mercato Pokémon riprogettato come bacheca annunci incerta: online annunci reali dei giocatori (catture non utili alla loro fazione, prezzo scelto con consiglio, scadenza 2 giorni con reso, acquisto atomico/idempotente, denaro al venditore da riscuotere con claim+ack, niente leggendari) più annunci NPC simulati come offline (mercato misto).
- Offline annunci NPC: un po' di tutto con progressione (rarità/livello/BST per giorno, Paradosso dal giorno 21), stock 0-5 non garantito, specie del tuo tipo non assicurate, prezzi dinamici. Catturare resta certo e premiato (punti, Pokédex, fiducia, IV); comprare non dà punti/fiducia/Pokédex catturato.

## Novità v1.74

- IV e nature casuali canonici: rimossi bonus cattura (2 IV a 25-31 e 50% natura adatta), anche per cromatici e mercato; eccezione Alfa dichiarata (3 IV elevati, natura da ruolo). Punti/Pokédex/fiducia cattura invariati.
- Capsula Abilità rara e canonica: scambia solo le due abilità regolari, mai da/verso la nascosta, non consumata se regolare unica/nascosta; anteprima in Zaino e pulsante nel dettaglio squadra/Box. Trovata resta Capsula il 35% delle volte, max 3 trovate per guerra; mercante errante esclusivo dal giorno 12.
- Rimossa l'informativa lunga dal Mercato Pokémon.
- Torneo dei Campioni giorno 30 scrollabile: classi blocco scroll rimosse, touch pan-y, modale attesa stale chiusa, posizione preservata nei sync, pulsante partita sticky.

## Novità v1.75

- Torneo dei Campioni: corretto il rimbalzo dello scroll in alto segnalato offline (e valido anche online). Scroll sul documento invece che su body, overflow-anchor disattivato, posizione catturata da window/scrollingElement/body e preservata attorno a render, timer locali, modali, cambio turno/rientro da battaglia e sync online; niente scrollTo in alto sullo stesso schermo.

## Novità v1.76

- Impostazioni: sezione **Regole — Manuale di istruzioni** completa (11 sezioni), navigabile per categorie e ricercabile; rimosse le schede regole sparse da Guerra e Guerra e Statistiche.
- Torneo dei Campioni a qualificazione vera: per ogni fazione entra solo il primo del registro punti della fazione (capo, NPC e giocatori veri sullo stesso piano). Se non sei primo non partecipi: sei spettatore e segui il tabellone partita per partita. Spareggio a pari punti con sorteggio sigillato deterministico.
- Online: snapshot qualificazione e tabellone autorevoli sul server alla chiusura del giorno 30; bonus nel ledger idempotente, campione reale gioca e riporta l'esito, spettatore simula solo partite NPC (partite di campioni reali sbloccabili solo dopo lunga assenza). Guerre già finite prima della v1.76: nessun secondo torneo/bonus.
