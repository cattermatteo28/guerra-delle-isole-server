// Pokémon: Guerra delle Isole — server online (v1.55)
// Node >=18. Storage principale: MongoDB Atlas gratuito tramite
// MONGODB_URI (driver 'mongodb' in package.json); file JSON locale
// solo come fallback per prove senza account. MongoDB è solo il
// database: il server Node gira su Render/VPS/PC. L'app usa di
// default https://guerra-delle-isole-online.onrender.com (nome
// servizio in render.yaml), senza campo URL visibile all'utente.
// Il server è autoritativo su: guerra/stagione, alleanze, slot
// 18x5 (capo NPC + 4 slot giocatore-o-NPC), registro punti
// idempotente, orologio giornaliero, simulazione NPC (solo slot
// npc), classifiche, squadre fantasma dei giocatori veri.
// v1.40: account in attesa di fazione (creatore e join senza
// fazione), impostazioni guerra (timer dungeon + scadenza
// giornata, modifiche dal creatore applicate al giorno dopo),
// fine giornata dichiarata da tutti i giocatori, presenza +
// sync, chat fazione/alleanza/globale, PvP sincrono nel dungeon
// (sfida ravvicinata, azioni a turni, snapshot dell'host).
"use strict";
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = parseInt(process.env.PORT || "8787", 10);
const DATA_FILE = process.env.DATA_FILE ||
  path.join(__dirname, "data", "wars.json");
const ADMIN_KEY = process.env.ADMIN_KEY || "";
const WAR_DAYS = 30;
const VERSION = "2.12";
// v1.55 aggiornamento in-app: il server dichiara ultima versione
// APK, URL di download e note. Configurabili da Render senza
// ripubblicare l'app; default sicuri (nessun URL = nessun download).
const LATEST_APK_VERSION = process.env.LATEST_APK_VERSION || VERSION;
const LATEST_APK_URL = process.env.LATEST_APK_URL || "";
const LATEST_APK_NOTES = process.env.LATEST_APK_NOTES ||
  "Partite pubbliche senza codice e scadenze giornata da 10 minuti.";
// v1.54 cap dungeon: per giocatore massimo 4 visibili in dungeon
// (sé stesso + 1 alleato + 2 nemici), selezione stabile lato server.
const DUNGEON_MAX_ALLY = 1;
const DUNGEON_MAX_ENEMY = 2;
// v1.62 stanze parallele: massimo 4 umani contemporanei/istanza.
const DUNGEON_ROOM_CAPACITY = 4;

const TYPES = ["Normale","Fuoco","Acqua","Erba","Elettro","Ghiaccio",
  "Lotta","Veleno","Terra","Volante","Psico","Coleottero","Roccia",
  "Spettro","Drago","Buio","Acciaio","Folletto"];
const LEADERS = {Normale:"Chiara",Fuoco:"Blaine",Acqua:"Misty",
  Erba:"Erika",Elettro:"Lt. Surge",Ghiaccio:"Lorelei",Lotta:"Bruno",
  Veleno:"Koga",Terra:"Giovanni",Volante:"Valerio",Psico:"Sabrina",
  Coleottero:"Raffaello",Roccia:"Brock",Spettro:"Agatha",
  Drago:"Lance",Buio:"Cyrus",Acciaio:"Jasmine",Folletto:"Valérie"};
const NPC_NAMES = ["Marco","Giulia","Luca","Sofia","Alessandro",
  "Valentina","Davide","Francesca","Simone","Elena","Andrea",
  "Martina","Federico","Alessia","Stefano","Giorgia","Lorenzo",
  "Sara","Gabriele","Federica","Riccardo","Silvia","Emanuele",
  "Roberta","Daniele","Cristina","Fabio","Monica","Paolo","Laura",
  "Anna","Michele","Paola","Roberto","Elisa","Antonio","Maria",
  "Giuseppe","Claudia","Vincenzo","Simona","Alberto","Daniela",
  "Massimo","Barbara","Claudio","Patrizia","Maurizio","Tiziana",
  "Sergio","Rita","Giancarlo","Lucia","Enrico","Marta","Filippo",
  "Ilaria","Nicola","Veronica","Tommaso","Beatrice","Samuele",
  "Arianna","Edoardo","Camilla","Pietro","Greta","Leonardo",
  "Alice","Mattia","Diego","Noemi","Cristian","Vanessa","Ivan",
  "Serena","Mirko","Debora","Alex","Jessica","Kevin","Melissa"];

// Tetti anti-cheat per fonte/giorno (punti positivi). Il client
// gioca in locale; il server accetta solo entro questi limiti.
// Gli accrediti PvP decisi dal server bypassano i tetti ma sono
// registrati con source "pvp", quindi contano nel consumo del giorno.
const SOURCE_CAPS = {
  capture: 35, wild: 60, trainer: 90, roamer: 120, mission: 120,
  dungeon: 80, event: 90, camp: 120, warTool: 140, boss: 320,
  tournament: 260, pvp: 160, other: 80
};
const DAILY_POS_CAP = 650;   // tetto totale positivo/giorno
const DAILY_NEG_CAP = -220;  // malus massimo/giorno

// ---------- store: JSON locale oppure MongoDB Atlas ----------
// DB in memoria è la copia di lavoro (una sola istanza server);
// ogni modifica viene persistita con debounce: scrittura atomica
// su file, oppure upsert di un unico documento su MongoDB.
let DB = { wars: {} };
let storageMode = "json";       // "json" | "mongodb"
let mongoColl = null;           // collection MongoDB (se attiva)
const MONGODB_URI = process.env.MONGODB_URI || "";
const MONGODB_DB = process.env.MONGODB_DB || "guerra_isole";
function loadDb(){
  try { DB = JSON.parse(fs.readFileSync(DATA_FILE, "utf8")); }
  catch(e){ DB = { wars: {} }; }
  if(!DB.wars) DB.wars = {};
  for(const war of Object.values(DB.wars)) ensureWar(war);
}
async function loadFromMongo(coll){
  const doc = await coll.findOne({ _id: "main" });
  DB = doc && doc.wars ? { wars: doc.wars } : { wars: {} };
  for(const war of Object.values(DB.wars)) ensureWar(war);
  return Object.keys(DB.wars).length;
}
async function persistNow(){
  if(storageMode === "mongodb" && mongoColl){
    await mongoColl.replaceOne({ _id: "main" },
      { _id: "main", wars: DB.wars, updatedAt: new Date() },
      { upsert: true });
    return;
  }
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  const tmp = DATA_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(DB));
  fs.renameSync(tmp, DATA_FILE); // atomica
}
let saveTimer = null;
function saveDb(){
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    persistNow().catch(e =>
      console.error("persistenza fallita:", e.message));
  }, 30);
}
// Inizializza lo storage. Con MONGODB_URI usa Atlas (il driver
// viene richiesto solo in quel caso: senza URI resta zero-dep).
async function initStorage(collOverride){
  if(collOverride){ // usato dai test con collection finta
    mongoColl = collOverride; storageMode = "mongodb";
    await loadFromMongo(mongoColl);
    return storageMode;
  }
  if(MONGODB_URI){
    let MongoClient;
    try { ({ MongoClient } = require("mongodb")); }
    catch(e){
      throw new Error("MONGODB_URI impostata ma driver 'mongodb' " +
        "non installato: esegui 'npm install' nella cartella server.");
    }
    const client = new MongoClient(MONGODB_URI);
    await client.connect();
    mongoColl = client.db(MONGODB_DB).collection("state");
    storageMode = "mongodb";
    const n = await loadFromMongo(mongoColl);
    console.log("Storage MongoDB Atlas: " + n + " guerre caricate.");
    return storageMode;
  }
  storageMode = "json";
  loadDb();
  return storageMode;
}

// ---------- util ----------
const rnd = n => crypto.randomBytes(n).toString("hex");
const inviteCode = () =>
  crypto.randomBytes(4).toString("base64url").toUpperCase()
    .replace(/[^A-Z0-9]/g, "X").slice(0, 6);
const hashPin = (pin, salt) =>
  crypto.scryptSync(String(pin), salt, 32).toString("hex");
const tokenHash = token =>
  crypto.createHash("sha256").update(token).digest("hex");
function shuffle(a){
  a = a.slice();
  for(let i = a.length - 1; i > 0; i--){
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const clone = v => v == null ? v : JSON.parse(JSON.stringify(v));
function classifySource(reason){
  const r = String(reason || "").toLowerCase();
  if(/pvp|sfida online/.test(r)) return "pvp";
  if(/cattura/.test(r)) return "capture";
  if(/torneo/.test(r)) return "tournament";
  if(/capo|boss|comandante|luogotenente|finale/.test(r)) return "boss";
  if(/rivale/.test(r)) return "roamer";
  if(/missione/.test(r)) return "mission";
  if(/accampamento|campo/.test(r)) return "camp";
  if(/consegnato|strumento|medaglia|emblema|cristallo|reliquia|frammento/.test(r)) return "warTool";
  if(/uscita|dungeon|piani/.test(r)) return "dungeon";
  if(/evento/.test(r)) return "event";
  if(/allenatore/.test(r)) return "trainer";
  if(/selvatico/.test(r)) return "wild";
  return "other";
}

// ---------- impostazioni e migrazione guerre vecchie ----------
// settings: dungeonMinutes 5|10|15 (default 10),
// dayDeadlineHours 2|6|12|24 da UI (default 24); il server accetta
// qualunque numero clampato 0.01..168 (serve ai test e a guerre
// lampo tra amici). sanitize fonde l'input sopra `base`.
function sanitizeSettings(input, base){
  const src = input && typeof input === "object" ? input : {};
  const dm = Number(src.dungeonMinutes);
  const dh = src.dayDeadlineHours == null ? NaN
    : Number(src.dayDeadlineHours);
  return {
    dungeonMinutes: [5, 10, 15].includes(dm) ? dm
      : (base && [5, 10, 15].includes(base.dungeonMinutes)
         ? base.dungeonMinutes : 10),
    dayDeadlineHours: Number.isFinite(dh) ? clamp(dh, 0.01, 168)
      : (base && Number.isFinite(base.dayDeadlineHours)
         ? clamp(base.dayDeadlineHours, 0.01, 168) : 24)
  };
}
// Porta una guerra (nuova, caricata da JSON/Mongo o creata da una
// versione vecchia) alla forma v1.40. Idempotente, economica:
// chiamata a ogni accesso alla guerra.
function ensureWar(war){
  if(!war || typeof war !== "object") return war;
  if(!war.settings)
    war.settings = sanitizeSettings(
      { dayDeadlineHours: war.dayLengthHours });
  else war.settings = sanitizeSettings(war.settings);
  war.dayLengthHours = war.settings.dayDeadlineHours; // legacy
  war.pendingSettings = war.pendingSettings
    ? sanitizeSettings(war.pendingSettings, war.settings) : null;
  if(war.creatorSlotId === undefined) war.creatorSlotId = null;
  // v1.64: guerre vecchie = private (mai in lista pubblica).
  war.visibility = war.visibility === "public" ? "public" : "private";
  if(!Number.isInteger(war.dungeonSeed))
    war.dungeonSeed = crypto.randomInt(1, 2147483647);
  if(!war.finishedBy || typeof war.finishedBy !== "object")
    war.finishedBy = {};
  if(!war.presence || typeof war.presence !== "object")
    war.presence = {};
  ensureDungeonRooms162(war);
  if(!war.chat || typeof war.chat !== "object") war.chat = {};
  ensureCoop165(war);
  ensureMarket173(war);
  if(!war.pvp || typeof war.pvp !== "object") war.pvp = {};
  if(!Array.isArray(war.pvp.challenges)) war.pvp.challenges = [];
  if(!Array.isArray(war.pvp.battles)) war.pvp.battles = [];
  if(!war.pvp.cooldowns || typeof war.pvp.cooldowns !== "object")
    war.pvp.cooldowns = {};
  if(!Array.isArray(war.ledger)) war.ledger = [];
  if(!Array.isArray(war.processedDays)) war.processedDays = [];
  if(war.tournament176 === undefined) war.tournament176 = null;
  if(war.finishedAt176 === undefined) war.finishedAt176 = null;
  // Guerra già finita prima della v1.76: il torneo locale è già
  // stato disputato dai client; niente secondo tabellone/bonus.
  if(war.status === "finished" && !war.tournament176 &&
     !war.finishedAt176)
    war.tournament176 = { legacy176:true, completed:true,
      champion:null, champions:{}, matches:[], log:[
      "Torneo già disputato prima della v1.76: nessun bonus " +
      "viene accreditato una seconda volta."] };
  if(!war.accounts || typeof war.accounts !== "object")
    war.accounts = {};
  // Migrazione v1.39: war.players -> war.accounts.
  if(war.players && typeof war.players === "object"){
    for(const [hash, p] of Object.entries(war.players)){
      if(!war.accounts[hash] && p)
        war.accounts[hash] = { nick: p.nick, pinSalt: p.pinSalt,
          pinHash: p.pinHash, slotId: p.slotId || null,
          creator: !!p.creator };
    }
    delete war.players;
  }
  for(const a of Object.values(war.accounts)){
    if(a.slotId === undefined) a.slotId = null;
    a.creator = !!a.creator;
    if(a.creator && a.slotId && !war.creatorSlotId)
      war.creatorSlotId = a.slotId;
  }
  // v1.55 lobby: guerre esistenti (status open/finished o senza
  // status) restano avviate; solo le nuove nascono in attesa.
  if(!["lobby", "open", "finished"].includes(war.status))
    war.status = "open";
  if(war.startedAt === undefined)
    war.startedAt = war.status === "lobby" ? null
      : (war.dayStartedAt || war.createdAt || Date.now());
  if(war.status === "lobby"){ war.dayStartedAt = null; }
  else if(!war.dayStartedAt)
    war.dayStartedAt = war.startedAt || war.createdAt || Date.now();
  return war;
}
loadDb(); // default immediato; initStorage() ricarica se Mongo

// ---------- guerra ----------
function createWar(name, dayLengthHours, settingsInput, visibility){
  // Compat: createWar(name, ore) v1.39 oppure settings esplicite.
  if(dayLengthHours && typeof dayLengthHours === "object" &&
     !settingsInput) settingsInput = dayLengthHours;
  const settings = sanitizeSettings(settingsInput ||
    (dayLengthHours != null
      ? { dayDeadlineHours: dayLengthHours } : {}));
  const types = shuffle(TYPES);
  const alliances = { Aurora: types.slice(0, 9),
                      Crepuscolo: types.slice(9) };
  const names = shuffle(NPC_NAMES);
  let ni = 0;
  const slots = [];
  for(const t of TYPES){
    slots.push({ id: "slot-" + t + "-0", faction: t, kind: "npc",
      leader: true, name: LEADERS[t], points: 8 + Math.floor(Math.random() * 11),
      skill: 1 + Math.random() * 0.25, form: 0, team: null });
    for(let i = 1; i <= 4; i++)
      slots.push({ id: "slot-" + t + "-" + i, faction: t, kind: "npc",
        leader: false, name: names[ni++ % names.length],
        points: Math.floor(Math.random() * 13),
        skill: 0.7 + Math.random() * 0.65, form: 0, team: null });
  }
  const now = Date.now();
  const war = {
    id: "war-" + rnd(6), invite: inviteCode(),
    name: String(name || "Guerra di Asteria").slice(0, 60),
    createdAt: now, day: 1, status: "lobby", startedAt: null,
    visibility: visibility === "public" ? "public" : "private",
    settings, pendingSettings: null, creatorSlotId: null,
    dungeonSeed: crypto.randomInt(1, 2147483647),
    dayLengthHours: settings.dayDeadlineHours,
    dayStartedAt: null, alliances, slots,
    ledger: [], accounts: {}, // tokenHash -> {nick,pinSalt,pinHash,slotId,creator}
    finishedBy: {}, presence: {}, chat: {},
    coop165: { groups: {}, invites: [], fog: {}, helpRewards: {} },
    dungeonRooms162: { day: 1, assignments: {} },
    pvp: { challenges: [], battles: [], cooldowns: {} },
    processedDays: []
  };
  DB.wars[war.id] = war;
  saveDb();
  return war;
}
const allianceOf = (war, t) =>
  war.alliances.Aurora.includes(t) ? "Aurora" : "Crepuscolo";
const slotOf = (war, slotId) =>
  war.slots.find(s => s.id === slotId) || null;
const dayEndsAt = war => war.status === "lobby" || !war.dayStartedAt
  ? null
  : war.dayStartedAt + war.settings.dayDeadlineHours * 3600e3;
function startWar(war){
  ensureWar(war);
  if(war.status === "open") return true; // idempotente
  if(war.status !== "lobby") return false;
  war.status = "open";
  war.startedAt = Date.now();
  war.day = 1;
  war.dayStartedAt = war.startedAt;
  war.finishedBy = {};
  war.dungeonRooms162 = { day: 1, assignments: {} };
  for(const pres of Object.values(war.presence))
    if(pres) pres.dungeon = null;
  saveDb();
  return true;
}
function totals(war){
  const faction = {}, alliance = { Aurora: 0, Crepuscolo: 0 };
  for(const t of TYPES) faction[t] = 0;
  for(const s of war.slots) faction[s.faction] += s.points;
  for(const t of TYPES) alliance[allianceOf(war, t)] += faction[t];
  return { faction, alliance };
}


// ---------- v1.65 comunella/co-op alleati ----------
// Gruppo di esplorazione tra alleati (max 4): stessa stanza,
// spawn vicini lato client, fog condivisa solo tra membri,
// chat gruppo, aiuto in battaglia col compagno vicino.
const COOP_MAX165 = 4;
function ensureCoop165(war){
  if(!war.coop165 || typeof war.coop165 !== "object")
    war.coop165 = { groups: {}, invites: [], fog: {}, helpRewards: {} };
  const c = war.coop165;
  if(!c.groups || typeof c.groups !== "object") c.groups = {};
  if(!Array.isArray(c.invites)) c.invites = [];
  if(!c.fog || typeof c.fog !== "object") c.fog = {};
  if(!c.helpRewards || typeof c.helpRewards !== "object")
    c.helpRewards = {};
  for(const [id, g] of Object.entries(c.groups)){
    if(!g || !Array.isArray(g.members)){ delete c.groups[id]; continue; }
    g.members = [...new Set(g.members)].filter(slotId => {
      const sl = Array.isArray(war.slots)
        ? war.slots.find(x => x.id === slotId) : null;
      return sl && sl.kind === "player";
    }).slice(0, COOP_MAX165);
    if(g.members.length < 2) delete c.groups[id];
  }
  const now = Date.now();
  c.invites = c.invites.filter(i => i && i.id &&
    (i.status !== "pending" || now < (i.expiresAt || 0))).slice(-100);
  return c;
}
function coopGroupOf165(war, slotId){
  if(!slotId) return null;
  ensureCoop165(war);
  for(const g of Object.values(war.coop165.groups))
    if(g.members.includes(slotId)) return g;
  return null;
}
function coopPartnerIds165(war, slotId){
  const g = coopGroupOf165(war, slotId);
  return g ? g.members.filter(id => id !== slotId) : [];
}
function coopView165(war, slotId){
  ensureCoop165(war);
  const g = coopGroupOf165(war, slotId);
  const info = id => {
    const sl = slotOf(war, id);
    const pres = war.presence[id] || null;
    return { slotId: id, name: sl ? sl.name : id,
      faction: sl ? sl.faction : null,
      alliance: sl ? allianceOf(war, sl.faction) : null,
      online: !!(pres && Date.now() - (pres.lastSeen || 0) < 25000),
      inDungeon: !!(pres && pres.dungeon && pres.dungeon.inDungeon),
      help165: !pres || !pres.dungeon ||
        pres.dungeon.help165 !== false };
  };
  const partnerFog = {};
  if(g) for(const id of g.members){
    if(id === slotId) continue;
    const f = war.coop165.fog[id];
    if(f && f.day === war.day) partnerFog[id] = clone(f);
  }
  return {
    group: g ? { id: g.id, createdAt: g.createdAt || null,
      members: g.members.map(info) } : null,
    invites: war.coop165.invites
      .filter(i => i.from === slotId || i.to === slotId)
      .map(i => ({ ...clone(i),
        fromName: (slotOf(war, i.from) || {}).name || i.from,
        toName: (slotOf(war, i.to) || {}).name || i.to })),
    partnerFog };
}
function sanitizeFog165(d, war){
  if(!d || typeof d !== "object") return null;
  const cells = Array.isArray(d.cells) ? d.cells : [];
  const clean = [];
  for(const c of cells.slice(0, 600)){
    const m = String(c).match(/^(\d{1,2}),(\d{1,2})$/);
    if(m) clean.push(m[1] + "," + m[2]);
  }
  return { day: parseInt(d.day, 10) || war.day,
    floor: parseInt(d.floor, 10) || 0,
    cells: [...new Set(clean)].slice(0, 500) };
}
function storePresence165(war, me, mySlot, p){
  const now = Date.now();
  let dungeon = null;
  if(p && p.dungeon && typeof p.dungeon === "object"){
    const d = p.dungeon;
    dungeon = {
      inDungeon: d.inDungeon !== false,
      day: parseInt(d.day, 10) || war.day,
      theme: String(d.theme || "").slice(0, 40),
      floor: parseInt(d.floor, 10) || 0,
      x: Number.isFinite(Number(d.x)) ? Number(d.x) : 0,
      y: Number.isFinite(Number(d.y)) ? Number(d.y) : 0,
      help165: d.help165 !== false,
      coop165: !!coopGroupOf165(war, me.slotId)
    };
    if(!dungeon.inDungeon) dungeon = null;
    if(dungeon && mySlot && dungeon.day === war.day){
      dungeon.room162 = assignDungeonRoom162(war, mySlot);
      const fog = sanitizeFog165(d.fog165, war);
      if(fog && fog.day === war.day){
        ensureCoop165(war);
        war.coop165.fog[mySlot.id] = fog;
      }
    }
  }
  const key = me.slotId || ("pending:" + me.nick.toLowerCase());
  war.presence[key] = {
    slotId: me.slotId || null, nick: me.nick,
    faction: mySlot ? mySlot.faction : null,
    alliance: mySlot ? allianceOf(war, mySlot.faction) : null,
    screen: String((p && p.screen) || "").slice(0, 40),
    dungeon, lastSeen: now
  };
  return now;
}

// ---------- v1.62 stanze dungeon parallele ----------
// Stessa mappa/seed giornaliero, istanze separate da max 4 umani.
// Assegnazione autoritativa riservata e stabile per giornata:
// rientrare lo stesso giorno rimette nella stessa stanza anche se
// nel frattempo si e' usciti/finita la run. Scelta bilanciata:
// prima stanza con posto e quota alleanza libera (2+2 con umani
// pari; quota proporzionale se le alleanze umane sono sbilanciate;
// guerra con <=4 umani = una sola stanza). Il quinto giocatore in
// una guerra bilanciata apre la Stanza 2.
function ensureDungeonRooms162(war){
  if(!war || typeof war !== "object") return null;
  const cur = war.dungeonRooms162;
  if(!cur || typeof cur !== "object" || cur.day !== war.day ||
     !cur.assignments || typeof cur.assignments !== "object"){
    war.dungeonRooms162 = { day: war.day, assignments: {} };
    // Migrazione guerra esistente a meta' giornata: chi e' gia' in
    // dungeon viene assegnato in ordine deterministico di slot.
    if(Array.isArray(war.slots) && war.presence && war.alliances){
      const inside = war.slots
        .filter(sl => sl.kind === "player" &&
          war.presence[sl.id] && war.presence[sl.id].dungeon &&
          war.presence[sl.id].dungeon.inDungeon &&
          war.presence[sl.id].dungeon.day === war.day)
        .sort((a, b) => a.id < b.id ? -1 : 1);
      for(const sl of inside) assignDungeonRoom162(war, sl, true);
    }
  } else {
    // Pulisci assegnazioni di slot non piu' umani/valide.
    for(const [slotId, room] of
        Object.entries(war.dungeonRooms162.assignments)){
      const sl = Array.isArray(war.slots)
        ? war.slots.find(x => x.id === slotId) : null;
      if(!sl || sl.kind !== "player" ||
         !Number.isInteger(room) || room < 1)
        delete war.dungeonRooms162.assignments[slotId];
    }
  }
  return war.dungeonRooms162;
}
function assignDungeonRoom162(war, slot, migrating){
  if(!war || !slot || slot.kind !== "player") return null;
  // Evita ricorsione ensure->assign->ensure in migrazione.
  if(!war.dungeonRooms162 || war.dungeonRooms162.day !== war.day)
    war.dungeonRooms162 = { day: war.day, assignments: {} };
  const rooms = war.dungeonRooms162;
  if(rooms.assignments[slot.id]) return rooms.assignments[slot.id];
  // v1.65: compagni di comunella nella stessa stanza se c'e' posto.
  const coopRoom = coopPartnerIds165(war, slot.id)
    .map(id => rooms.assignments[id]).find(Boolean);
  if(coopRoom){
    const used = Object.values(rooms.assignments)
      .filter(r => r === coopRoom).length;
    if(used < DUNGEON_ROOM_CAPACITY){
      rooms.assignments[slot.id] = coopRoom;
      if(!migrating) saveDb();
      return coopRoom;
    }
  }
  const humans = war.slots.filter(sl => sl.kind === "player");
  const counts = { Aurora: 0, Crepuscolo: 0 };
  for(const h of humans) counts[allianceOf(war, h.faction)]++;
  const myAlliance = allianceOf(war, slot.faction);
  const quota = humans.length <= DUNGEON_ROOM_CAPACITY
    ? DUNGEON_ROOM_CAPACITY
    : Math.max(1, Math.min(DUNGEON_ROOM_CAPACITY,
        Math.round(DUNGEON_ROOM_CAPACITY *
          counts[myAlliance] / Math.max(1, humans.length))));
  const byRoom = {};
  for(const [slotId, room] of Object.entries(rooms.assignments)){
    const sl = slotOf(war, slotId);
    if(!sl) continue;
    byRoom[room] = byRoom[room] ||
      { total: 0, Aurora: 0, Crepuscolo: 0 };
    byRoom[room].total++;
    byRoom[room][allianceOf(war, sl.faction)]++;
  }
  let chosen = null;
  for(let room = 1; ; room++){
    const r = byRoom[room] || { total: 0, Aurora: 0, Crepuscolo: 0 };
    if(r.total < DUNGEON_ROOM_CAPACITY && r[myAlliance] < quota){
      chosen = room; break;
    }
    if(room > humans.length + 2){ chosen = room; break; }
  }
  rooms.assignments[slot.id] = chosen;
  if(!migrating) saveDb(); // assegnazione persistita subito
  return chosen;
}
function dungeonRoomInfo162(war, slotId){
  ensureDungeonRooms162(war);
  const room = slotId
    ? war.dungeonRooms162.assignments[slotId] : null;
  if(!room) return null;
  const now = Date.now();
  let assigned = 0, present = 0;
  const presentAlliances = { Aurora: 0, Crepuscolo: 0 };
  for(const [id, r] of
      Object.entries(war.dungeonRooms162.assignments)){
    if(r !== room) continue;
    assigned++;
    const pres = war.presence[id];
    const d = pres && pres.dungeon;
    if(d && d.inDungeon && d.day === war.day &&
       now - (pres.lastSeen || 0) < 25000){
      present++;
      const sl = slotOf(war, id);
      if(sl) presentAlliances[allianceOf(war, sl.faction)]++;
    }
  }
  return { day: war.day, room, present, assigned,
    capacity: DUNGEON_ROOM_CAPACITY, presentAlliances };
}

// v1.54: chi può vedere/incontrare in dungeon il giocatore
// viewerSlotId. Solo giocatori nello stesso dungeon (giorno,
// tema, piano) con presenza fresca; ordinamento deterministico
// per distanza Manhattan crescente poi slotId, così a posizioni
// uguali la selezione è stabile tra una sync e l'altra e chi è
// più vicino è quello davvero incontrabile. Cap: 1 alleato,
// 2 nemici (totale 4 col giocatore stesso).
function dungeonVisibleIds(war, viewerSlotId){
  const out = new Set();
  const me = slotOf(war, viewerSlotId);
  const myPres = me && war.presence[me.id];
  const myD = myPres && myPres.dungeon;
  if(!me || !myD || !myD.inDungeon) return out;
  const now = Date.now();
  const myAlliance = allianceOf(war, me.faction);
  const myRoom = myD.day === war.day
    ? assignDungeonRoom162(war, me) : null;
  const cand = [];
  for(const s of war.slots){
    if(s.kind !== "player" || s.id === me.id) continue;
    const pres = war.presence[s.id];
    const d = pres && pres.dungeon;
    if(!d || !d.inDungeon) continue;
    if(now - (pres.lastSeen || 0) >= 25000) continue;
    // v1.60: tema ignorato — se warSeed/tema locale divergeva,
    // gli amici stesso giorno/piano non si vedevano mai.
    if(d.day !== myD.day || d.floor !== myD.floor) continue;
    // v1.62: istanze parallele isolate (presenza/bussola/PvP).
    if(d.day === war.day &&
       assignDungeonRoom162(war, s) !== myRoom) continue;
    cand.push({ id: s.id,
      ally: allianceOf(war, s.faction) === myAlliance,
      dist: Math.abs(d.x - myD.x) + Math.abs(d.y - myD.y) });
  }
  const partners = new Set(coopPartnerIds165(war, me.id));
  for(const c of cand) c.coop165 = partners.has(c.id);
  cand.sort((a, b) => (b.coop165 - a.coop165) ||
    a.dist - b.dist || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  let allies = 0, enemies = 0;
  for(const c of cand){
    if(c.ally && allies < DUNGEON_MAX_ALLY){ out.add(c.id); allies++; }
    else if(!c.ally && enemies < DUNGEON_MAX_ENEMY){
      out.add(c.id); enemies++; }
  }
  return out;
}

// ============================================================
// PATCH_V176_SERVER — Torneo dei Campioni autorevole.
// Qualificazione: per ogni fazione entra SOLO il primo del
// registro punti della fazione (capo, NPC e giocatori veri
// sullo stesso piano). Snapshot alla chiusura del giorno 30:
// prima di allora la qualificazione è solo un'anteprima.
// Spareggio a pari punti: sorteggio sigillato deterministico
// (hash guerra+slot), uguale per tutti i client.
// Il server possiede tabellone, risultati e bonus (ledger
// idempotente): NPC contro NPC simulati dal server; un
// campione reale gioca la sua partita sul client (contro
// NPC/squadra fantasma) e ne riporta l'esito, primo esito
// valido vince. Chi non si qualifica è spettatore.
// ============================================================
const TOURNAMENT_BONUS_176 = { prelim:40, ottavi:60, quarti:90,
  semi:140, finale:220 };
function hash176(str){
  return parseInt(crypto.createHash("sha256")
    .update(String(str)).digest("hex").slice(0, 8), 16);
}
function contenders176(war, faction){
  return war.slots.filter(s => s.faction === faction).map(s => ({
    tipo:faction, nome:s.name, id131:s.id, punti:s.points || 0,
    kind:s.kind, leader:!!s.leader,
    tie176:hash176(war.id + "|" + faction + "|" + s.id)
  })).sort((a, b) => (b.punti - a.punti) ||
    (b.tie176 - a.tie176) || (a.id131 < b.id131 ? -1 : 1))
    .map((c, i) => Object.assign(c, { rank176:i + 1 }));
}
function champion176(war, faction){
  const list = contenders176(war, faction);
  const top = list[0];
  return Object.assign({}, top, {
    alliance:allianceOf(war, faction),
    tieAtTop176:list.length > 1 && list[1].punti === top.punti,
    standings176:list
  });
}
function qualificationPreview176(war, mySlotId){
  const champions = {};
  for(const t of TYPES){
    const c = champion176(war, t);
    champions[t] = { tipo:t, nome:c.nome, id131:c.id131,
      punti:c.punti, kind:c.kind, leader:c.leader,
      alliance:c.alliance, tieAtTop176:c.tieAtTop176 };
  }
  const me = mySlotId ? slotOf(war, mySlotId) : null;
  let mine = null;
  if(me){
    const list = contenders176(war, me.faction);
    const idx = list.findIndex(c => c.id131 === me.id);
    mine = { faction:me.faction, rank176:idx + 1,
      punti:me.points || 0, qualified176:idx === 0,
      representative176:champions[me.faction],
      gap176:idx > 0 ? list[0].punti - (me.points || 0) : 0,
      standings176:list };
  }
  return { final176:war.status === "finished",
    champions176:champions, mine176:mine };
}
function createTournament176(war){
  if(war.tournament176) return war.tournament176;
  const t = totals(war);
  const seeded = TYPES.map(f => ({ tipo:f, punti:t.faction[f] || 0,
      tie176:hash176(war.id + "|seed|" + f) }))
    .sort((a, b) => (b.punti - a.punti) || (b.tie176 - a.tie176) ||
      (a.tipo < b.tipo ? -1 : 1));
  const champions = {};
  seeded.forEach((sd, i) => {
    const c = champion176(war, sd.tipo);
    c.seed = i + 1; c.factionPoints = sd.punti;
    champions[sd.tipo] = c;
  });
  const bySeed = n => seeded[n - 1].tipo;
  const matches = []; let mid = 0;
  const mk = (round, a, b) => ({ id:"m" + (++mid), round, a, b,
    winner:null, bonus:TOURNAMENT_BONUS_176[round],
    credited:false, readyAt176:Date.now() });
  matches.push(mk("prelim", bySeed(15), bySeed(18)));
  matches.push(mk("prelim", bySeed(16), bySeed(17)));
  const slot = n => n === 16 ? "W:m1" : n === 15 ? "W:m2" : bySeed(n);
  [[1,16],[8,9],[5,12],[4,13],[6,11],[3,14],[7,10],[2,15]]
    .forEach(pr => matches.push(mk("ottavi", slot(pr[0]), slot(pr[1]))));
  for(let i = 0; i < 4; i++)
    matches.push(mk("quarti", "W:m" + (3 + i * 2), "W:m" + (4 + i * 2)));
  matches.push(mk("semi", "W:m11", "W:m12"));
  matches.push(mk("semi", "W:m13", "W:m14"));
  matches.push(mk("finale", "W:m15", "W:m16"));
  war.tournament176 = { v176:true, server176:true, started:true,
    completed:false, champions, matches, champion:null,
    createdAt176:Date.now(), log:[] };
  return war.tournament176;
}
function resolveRef176(ref, t){
  if(!ref) return null;
  if(String(ref).indexOf("W:") === 0){
    const m = t.matches.find(x => x.id === String(ref).slice(2));
    return m ? m.winner : null;
  }
  return ref;
}
function matchReady176(m, t){
  return !m.winner && resolveRef176(m.a, t) && resolveRef176(m.b, t);
}
function refreshTournament176(war){
  const t = war.tournament176;
  if(!t || t.legacy176) return t;
  for(const m of t.matches)
    if(matchReady176(m, t) && !m.readyAt176)
      m.readyAt176 = Date.now();
  const final = t.matches[t.matches.length - 1];
  if(final && final.winner && !t.completed){
    t.completed = true; t.champion = final.winner;
  }
  return t;
}
function creditTournament176(war, m, winnerType){
  const t = war.tournament176;
  if(m.credited) return false;
  m.credited = true;
  const champ = t.champions[winnerType];
  const slot = champ ? slotOf(war, champ.id131) : null;
  if(slot) awardPoints(war, slot, m.bonus,
    "tournament176-" + m.id, "tournament");
  return true;
}
function settleMatch176(war, m, winnerType, how){
  const t = war.tournament176;
  const a = resolveRef176(m.a, t), b = resolveRef176(m.b, t);
  m.winner = winnerType; m.how176 = how || "simulata";
  creditTournament176(war, m, winnerType);
  const labels = { prelim:"Turno preliminare", ottavi:"Ottavi di finale",
    quarti:"Quarti di finale", semi:"Semifinale", finale:"Finale" };
  t.log.push(labels[m.round] + ": " + t.champions[winnerType].nome +
    " (" + winnerType + ") batte " +
    t.champions[winnerType === a ? b : a].nome + " (" +
    (winnerType === a ? b : a) + ") · +" + m.bonus + " pt.");
  refreshTournament176(war);
  saveDb();
  return m;
}
function simulateMatch176(war, m){
  const t = war.tournament176;
  const a = resolveRef176(m.a, t), b = resolveRef176(m.b, t);
  const ca = t.champions[a], cb = t.champions[b];
  const strength = c => (19 - c.seed) * 6 + (c.punti || 0) / 220 +
    (c.leader ? 4 : 0) + (c.kind === "player" ? 2 : 0);
  const pA = 1 / (1 + Math.exp(-(strength(ca) - strength(cb)) / 14));
  const roll = hash176(war.id + "|" + m.id + "|" + ca.id131 + "|" +
    cb.id131) / 4294967296;
  return settleMatch176(war, m, roll < pA ? a : b, "simulata");
}
function nextReadyMatch176(war){
  const t = refreshTournament176(war);
  if(!t || t.legacy176 || t.completed) return null;
  return t.matches.find(m => matchReady176(m, t)) || null;
}
function tournamentView176(war, mySlotId){
  const t = refreshTournament176(war);
  if(!t) return null;
  const view = clone(t);
  const me = mySlotId ? slotOf(war, mySlotId) : null;
  if(me && !t.legacy176){
    const champ = t.champions[me.faction];
    view.myQualified176 = !!(champ && champ.id131 === me.id);
    view.myRepresentative176 = champ || null;
  }
  const next = nextReadyMatch176(war);
  view.nextMatchId176 = next ? next.id : null;
  return view;
}

function publicState(war, mySlotId){
  ensureWar(war);
  expireChallenges(war);
  const now = Date.now();
  const t = totals(war);
  const humans = war.slots.filter(s => s.kind === "player");
  // Cap v1.54: le coordinate dungeon degli altri sono esposte
  // solo se rientrano nel campo visivo del richiedente (max
  // 1 alleato + 2 nemici). Presenza/classifica/chat restano
  // complete: il cap riguarda incontri e visibilità in dungeon.
  const visible = dungeonVisibleIds(war, mySlotId);
  const players = humans.map(s => {
    const pres = war.presence[s.id] || null;
    let presence = pres ? clone(pres) : null;
    const inView = s.id === mySlotId || visible.has(s.id);
    if(presence && !inView) presence.dungeon = null;
    if(presence && presence.dungeon &&
       presence.dungeon.day === war.day)
      presence.dungeon.room162 =
        war.dungeonRooms162.assignments[s.id] || null;
    return { slotId: s.id, name: s.name, faction: s.faction,
      alliance: allianceOf(war, s.faction), points: s.points || 0,
      online: !!(pres && now - (pres.lastSeen || 0) < 25000),
      finished: !!war.finishedBy[s.id],
      dungeonVisible: inView && !!(pres && pres.dungeon),
      coop165: coopPartnerIds165(war, mySlotId).includes(s.id),
      presence };
  });
  const lobbyPlayers = Object.values(war.accounts).map(a => {
    const slot = a.slotId ? slotOf(war, a.slotId) : null;
    const pres = war.presence[a.slotId ||
      ("pending:" + String(a.nick || "").toLowerCase())];
    return { nick: a.nick, creator: !!a.creator,
      slotId: a.slotId || null,
      faction: slot ? slot.faction : null,
      alliance: slot ? allianceOf(war, slot.faction) : null,
      ready: !!slot,
      online: !!(pres && now - (pres.lastSeen || 0) < 25000) };
  }).sort((a, b) => (b.creator - a.creator) ||
    String(a.nick).localeCompare(String(b.nick)));
  return {
    warId: war.id, name: war.name, day: war.day, version: VERSION,
    visibility: war.visibility || "private",
    lobby: war.status === "lobby", startedAt: war.startedAt || null,
    lobbyPlayers,
    status: war.status, dayLengthHours: war.dayLengthHours,
    settings: clone(war.settings),
    pendingSettings: clone(war.pendingSettings),
    creatorSlotId: war.creatorSlotId,
    dungeonSeed: war.dungeonSeed,
    dungeonRoom162: mySlotId
      ? dungeonRoomInfo162(war, mySlotId) : null,
    coop165: mySlotId ? coopView165(war, mySlotId) : null,
    serverNow: now, dayStartedAt: war.dayStartedAt,
    dayEndsAt: dayEndsAt(war),
    alliances: war.alliances, factionPoints: t.faction,
    alliancePoints: t.alliance,
    players,
    // v1.61: classifica soli giocatori reali, separata dagli NPC
    humanLeaderboard: players.slice()
      .sort((a, b) => (b.points || 0) - (a.points || 0) ||
        String(a.name).localeCompare(String(b.name)))
      .map(p => ({ slotId: p.slotId, name: p.name,
        faction: p.faction, alliance: p.alliance,
        points: p.points || 0, online: p.online,
        finished: p.finished })),
    humanCount: humans.length,
    finishedCount: players.filter(p => p.finished).length,
    slots: war.slots.map(s => ({ id: s.id, faction: s.faction,
      alliance: allianceOf(war, s.faction), kind: s.kind,
      leader: s.leader, name: s.name, points: s.points,
      hasTeam: !!(s.team && s.team.length), mine: s.id === mySlotId })),
    tournament176: tournamentView176(war, mySlotId),
    qualification176: qualificationPreview176(war, mySlotId),
    leaderboard: war.slots.slice()
      .sort((a, b) => b.points - a.points).slice(0, 30)
      .map(s => ({ name: s.name, faction: s.faction,
        alliance: allianceOf(war, s.faction), kind: s.kind,
        leader: s.leader, points: s.points, mine: s.id === mySlotId }))
  };
}
// Accredito diretto deciso dal server (PvP): bypassa i tetti ma
// resta nel registro con la sua source, quindi conta nei consumi
// giornalieri. Idempotente per chiave.
function awardPoints(war, slot, delta, key, source){
  if(war.ledger.some(e => e.key === key)) return false;
  slot.points = Math.max(0, slot.points + delta);
  war.ledger.push({ key, slotId: slot.id, faction: slot.faction,
    alliance: allianceOf(war, slot.faction), source, delta,
    day: war.day, ts: Date.now() });
  return true;
}
// v1.45 Pressione di alleanza: chi e' avanti guadagna poco di piu'
// ma gli errori costano di piu'; chi e' indietro rimonta.
function momentum145(war, alliance){
  const t = totals(war);
  const mine = t.alliance[alliance] || 0;
  const theirs = t.alliance[alliance === "Aurora" ? "Crepuscolo" : "Aurora"] || 0;
  const margin = mine - theirs, a = Math.abs(margin);
  const tier = a >= 300 ? 2 : a >= 100 ? 1 : 0;
  if(!tier || !margin) return {tier:0, label:"Equilibrio", malusMult:1, npcPct:0, margin};
  if(margin > 0) return {tier, label:tier===2?"Dominio":"Pressione",
    malusMult:tier===2?1.25:1.15, npcPct:tier===2?0.01:0.005, margin};
  return {tier, label:"Rimonta", malusMult:tier===2?0.8:0.9,
    npcPct:tier===2?0.025:0.015, margin};
}
// Simulazione giornaliera: SOLO slot npc. I giocatori veri
// guadagnano solo da transazioni reali.
function simulateNpcDay(war){
  const day = war.day;
  const t = totals(war);
  const gains = [];
  // v1.41 NPC competitivi (stessa curva del client): top NPC
  // ~95-100 pt/giorno a inizio guerra. Catch-up naturale se un
  // giocatore umano viaggia molto piu' veloce del miglior NPC.
  const topNpc = Math.max.apply(null, war.slots
    .filter(x => x.kind !== "player").map(x => x.points || 0).concat([0]));
  const topHuman = Math.max.apply(null, war.slots
    .filter(x => x.kind === "player").map(x => x.points || 0).concat([0]));
  const paceGap = topHuman / Math.max(1, day) - topNpc / Math.max(1, day);
  const catchUp = clamp((paceGap - 8) * 0.3, 0, 14);
  for(const s of war.slots){
    if(s.kind === "player") continue;
    const al = allianceOf(war, s.faction);
    const diff = al === "Aurora"
      ? t.alliance.Crepuscolo - t.alliance.Aurora
      : t.alliance.Aurora - t.alliance.Crepuscolo;
    s.form = clamp((s.form || 0) * 0.6 +
      (Math.random() + Math.random() - 1) * 4.8, -6, 6);
    const skill = s.skill || 1;
    let gain = (48 + day * 2.5) * Math.pow(skill, 1.25) +
      (Math.random() + Math.random() - 1) * 14 + s.form +
      catchUp * Math.min(1.2, skill) +
      clamp(diff / 900, -4, 7);
    gain *= 1 + momentum145(war, al).npcPct; // v1.45 rimonta/dominio
    if(s.leader) gain *= 0.5;
    if(Math.random() < 0.02 + (skill > 1.2 ? 0.05 : 0))
      gain += 25 + Math.random() * 35;
    const g = Math.max(0, Math.round(gain));
    s.points += g;
    gains.push({ slotId: s.id, name: s.name, faction: s.faction, gain: g });
    war.ledger.push({ key: "sim-d" + day + "-" + s.id,
      slotId: s.id, faction: s.faction, alliance: al,
      source: "npc-sim", delta: g, day, ts: Date.now() });
  }
  return gains;
}
function advanceDay(war, opts){
  ensureWar(war);
  if(war.status !== "open") return null;
  if(war.processedDays.includes(war.day)) return null;
  war.processedDays.push(war.day);
  const gains = simulateNpcDay(war);
  // Le impostazioni in attesa valgono dal giorno nuovo.
  if(war.pendingSettings){
    war.settings = sanitizeSettings(war.pendingSettings);
    war.pendingSettings = null;
    war.dayLengthHours = war.settings.dayDeadlineHours;
  }
  war.finishedBy = {};
  for(const pres of Object.values(war.presence))
    if(pres) pres.dungeon = null;
  if(war.day >= WAR_DAYS){
    war.status = "finished";
    war.finishedAt176 = Date.now();
    createTournament176(war);
  }
  else {
    war.day += 1;
    war.dayStartedAt = (opts && opts.nextDayStartedAt) || Date.now();
  }
  saveDb();
  return gains;
}
// Orologio: avanza i giorni scaduti (guerre da 30 giorni reali).
// catchUpDays gira anche a ogni richiesta HTTP: su hosting gratuiti
// che "dormono" (Render free) il server si sveglia alla prima
// richiesta e recupera tutti i giorni scaduti mentre dormiva,
// mantenendo la cadenza originale delle scadenze.
function catchUpDays(){
  let changed = false;
  for(const war of Object.values(DB.wars)){
    ensureWar(war);
    let iter = 0;
    while(war.status === "open" && iter < 40 &&
          Date.now() >= dayEndsAt(war)){
      const scheduled = dayEndsAt(war);
      if(!advanceDay(war, { nextDayStartedAt: scheduled })) break;
      changed = true; iter++;
    }
  }
  if(changed) saveDb();
  return changed;
}
setInterval(catchUpDays, 30000).unref();

// ---------- account ----------
function findAccount(war, nick){
  for(const [hash, a] of Object.entries(war.accounts))
    if(a.nick && a.nick.toLowerCase() === nick.toLowerCase())
      return { hash, account: a };
  return null;
}
function issueToken(war, account, oldHash){
  if(oldHash) delete war.accounts[oldHash];
  const token = rnd(24);
  war.accounts[tokenHash(token)] = account;
  return token;
}
function createAccount(war, nick, pin, creator){
  const salt = rnd(8);
  const account = { nick, pinSalt: salt, pinHash: hashPin(pin, salt),
    slotId: null, creator: !!creator };
  const token = issueToken(war, account);
  return { account, token };
}
// Assegna uno slot libero (non capo) della fazione. null se piena.
function assignSlot(war, account, faction){
  const slot = war.slots.find(s => s.faction === faction &&
    !s.leader && s.kind === "npc");
  if(!slot) return null;
  slot.kind = "player"; slot.name = account.nick; slot.team = null;
  account.slotId = slot.id;
  if(account.creator) war.creatorSlotId = slot.id;
  war.ledger.push({ key: "join-" + slot.id, slotId: slot.id,
    faction: slot.faction, alliance: allianceOf(war, slot.faction),
    source: "join", delta: 0, day: war.day, ts: Date.now() });
  return slot;
}
function authPlayer(war, req){
  ensureWar(war);
  const h = req.headers.authorization || "";
  const token = h.replace(/^Bearer\s+/i, "");
  if(!token) return null;
  const hash = tokenHash(token);
  const a = war.accounts[hash];
  return a ? { ...a, tokenHash: hash } : null;
}
// L'account vero (mutabile) dietro la copia restituita da authPlayer.
const realAccount = (war, me) => war.accounts[me.tokenHash];
// ---------- v1.64 partite pubbliche + scadenze brevi ----------
// Lista pubblica: solo guerre public in lobby/open non finite.
// Nessun dato sensibile: niente invite, token, PIN o account.
// Posti = slot non-capo liberi (72 = 18 fazioni x 4).
const MAX_HUMANS164 = 72;
function freeSlots164(war){
  return war.slots.filter(x => !x.leader && x.kind === "npc");
}
function publicWarSummary164(war){
  ensureWar(war);
  const free = freeSlots164(war);
  const creator = Object.values(war.accounts)
    .find(a => a.creator);
  return {
    warId: war.id, name: war.name,
    creator: creator ? creator.nick : null,
    status: war.status, day: war.day,
    humanCount: war.slots.filter(x => x.kind === "player").length,
    maxHumans: MAX_HUMANS164,
    freeSlots: free.length, full: free.length === 0,
    freeFactions: TYPES.filter(t =>
      free.some(x => x.faction === t)),
    dungeonMinutes: war.settings.dungeonMinutes,
    dayDeadlineHours: war.settings.dayDeadlineHours,
    dayEndsAt: dayEndsAt(war),
    createdAt: war.createdAt
  };
}
function listPublicWars164(){
  return Object.values(DB.wars).map(ensureWar)
    .filter(w => w.visibility === "public" &&
      ["lobby", "open"].includes(w.status))
    .sort((a, b) => (a.status === b.status
      ? b.createdAt - a.createdAt
      : a.status === "lobby" ? -1 : 1))
    .slice(0, 50).map(publicWarSummary164);
}
// Join condiviso codice/pubblica: stessa logica account/slot,
// recupero nickname+PIN e late join coerenti con la lobby.
function joinWar164(war, b, res){
  ensureWar(war);
  if(!["lobby", "open"].includes(war.status))
    return send(res, 409, { error: "guerra-chiusa" });
  const nick = String(b.nickname || "").trim().slice(0, 24);
  const pin = String(b.pin || "");
  if(!validNickPin164(nick, pin))
    return send(res, 400, { error: "nickname-o-pin" });
  const hasFaction = b.faction != null && b.faction !== "";
  if(hasFaction && !TYPES.includes(b.faction))
    return send(res, 400, { error: "fazione" });
  const found = findAccount(war, nick);
  if(found){
    const { account } = found;
    if(hashPin(pin, account.pinSalt) !== account.pinHash)
      return send(res, 401, { error: "pin-errato" });
    if(hasFaction && !account.slotId &&
       !war.slots.some(x => x.faction === b.faction &&
         !x.leader && x.kind === "npc"))
      return send(res, 409, { error: "fazione-piena" });
    const token = issueToken(war, account, found.hash);
    if(hasFaction && !account.slotId)
      assignSlot(war, account, b.faction);
    saveDb();
    return send(res, 200, { warId: war.id, token,
      invite: war.invite,
      slotId: account.slotId || null, recovered: true,
      creator: !!account.creator,
      state: publicState(war, account.slotId) });
  }
  if(freeSlots164(war).length === 0)
    return send(res, 409, { error: "guerra-piena" });
  if(hasFaction && !war.slots.some(x => x.faction === b.faction &&
       !x.leader && x.kind === "npc"))
    return send(res, 409, { error: "fazione-piena" });
  const { account, token } = createAccount(war, nick, pin, false);
  if(hasFaction) assignSlot(war, account, b.faction);
  saveDb();
  return send(res, 201, { warId: war.id, token,
    invite: war.invite,
    slotId: account.slotId || null, recovered: false,
    creator: false, state: publicState(war, account.slotId) });
}
const validNickPin164 = (nick, pin) =>
  nick.length >= 2 && pin.length >= 4;


// ---------- chat ----------
function chatKeysFor(war, slot){
  const keys = ["fazione:" + slot.faction,
          "alleanza:" + allianceOf(war, slot.faction), "globale"];
  const g = coopGroupOf165(war, slot.id);
  if(g) keys.push("gruppo:" + g.id);
  return keys;
}
function visibleChat(war, slot, since){
  const out = [];
  for(const key of chatKeysFor(war, slot))
    for(const m of war.chat[key] || [])
      if(m.ts > since) out.push(m);
  return out.sort((a, b) => a.ts - b.ts);
}

// ---------- PvP ----------
const pairKey = (a, b) => [a, b].sort().join("|");
function expireChallenges(war){
  const now = Date.now();
  let changed = false;
  for(const c of war.pvp.challenges){
    if(c.status === "pending" && now > c.expiresAt){
      c.status = "expired"; changed = true;
      const k = pairKey(c.from, c.to);
      war.pvp.cooldowns[k] =
        Math.max(war.pvp.cooldowns[k] || 0, now + 2 * 60e3);
    }
  }
  if(changed) saveDb();
  return changed;
}
function slotInfo(war, slotId){
  const s = slotOf(war, slotId);
  return s ? { slotId: s.id, name: s.name, faction: s.faction,
    alliance: allianceOf(war, s.faction) } : { slotId };
}
function challengeView(war, c){
  const from = slotInfo(war, c.from), to = slotInfo(war, c.to);
  return { ...clone(c),
    fromName: from.name, fromFaction: from.faction,
    fromAlliance: from.alliance,
    toName: to.name, toFaction: to.faction, toAlliance: to.alliance,
    players: [from, to] };
}
function battleView(war, b, viewerSlotId){
  const host = slotInfo(war, b.host), guest = slotInfo(war, b.guest);
  const submitted = id => !!(b.actions[id] &&
    b.actions[id].turn === b.turn);
  const both = submitted(b.host) && submitted(b.guest);
  const reveal = id => {
    const e = b.actions[id];
    // Forma doppia: entry.type e entry.action.type funzionano entrambi.
    return { ...clone(e.action), turn: e.turn, ts: e.ts,
             action: clone(e.action) };
  };
  const actions = {};
  if(both){ actions[b.host] = reveal(b.host);
            actions[b.guest] = reveal(b.guest); }
  else if(viewerSlotId && submitted(viewerSlotId))
    actions[viewerSlotId] = reveal(viewerSlotId);
  const flags = { host: submitted(b.host), guest: submitted(b.guest) };
  flags[b.host] = flags.host; flags[b.guest] = flags.guest;
  return { id: b.id, host: b.host, guest: b.guest, day: b.day,
    turn: b.turn, status: b.status, winner: b.winner || null,
    reason: b.reason || null, createdAt: b.createdAt,
    lastActivityAt: b.lastActivityAt,
    finishedAt: b.finishedAt || null,
    hostName: host.name, hostFaction: host.faction,
    hostAlliance: host.alliance,
    guestName: guest.name, guestFaction: guest.faction,
    guestAlliance: guest.alliance,
    players: [{ ...host, role: "host" }, { ...guest, role: "guest" }],
    teams: clone(b.teams),
    actionsSubmitted: flags, submitted: flags,
    actions, snapshot: clone(b.snapshot),
    snapshotTurn: b.snapshotTurn || 0 };
}
function finishBattle(war, battle, winnerSlotId, reason){
  if(battle.status === "finished") return false;
  const loserId = winnerSlotId === battle.host
    ? battle.guest : battle.host;
  battle.status = "finished";
  battle.winner = winnerSlotId;
  battle.reason = String(reason || "fine").slice(0, 40);
  battle.finishedAt = Date.now();
  battle.lastActivityAt = Date.now();
  const winner = slotOf(war, winnerSlotId);
  const loser = slotOf(war, loserId);
  if(winner) awardPoints(war, winner, 40,
    "pvp-" + battle.id + "-win", "pvp");
  if(loser) awardPoints(war, loser, -20,
    "pvp-" + battle.id + "-lose", "pvp");
  war.pvp.cooldowns[pairKey(battle.host, battle.guest)] =
    Date.now() + 10 * 60e3;
  saveDb();
  return true;
}
// Sfida/battaglia "mia" per la sync: pending/attiva, più l'esito
// recente (rifiuto/scadenza/fine) così l'altro client lo scopre.
function myPvp(war, slotId){
  if(!slotId) return { challenge: null, battle: null };
  expireChallenges(war);
  const now = Date.now();
  const mine = c => c.from === slotId || c.to === slotId;
  const challenges = war.pvp.challenges.filter(mine);
  let challenge = challenges.filter(c => c.status === "pending")
    .sort((a, b) => b.createdAt - a.createdAt)[0] || null;
  if(!challenge)
    challenge = challenges.filter(c =>
      (c.status === "refused" || c.status === "expired") &&
      now - (c.respondedAt || c.expiresAt || c.createdAt) < 2 * 60e3)
      .sort((a, b) => b.createdAt - a.createdAt)[0] || null;
  const battles = war.pvp.battles.filter(b =>
    b.host === slotId || b.guest === slotId);
  let battle = battles.filter(b => b.status === "active")
    .sort((a, b) => b.createdAt - a.createdAt)[0] || null;
  if(!battle)
    battle = battles.filter(b => b.status === "finished" &&
      now - (b.finishedAt || 0) < 5 * 60e3)
      .sort((a, b) => (b.finishedAt || 0) - (a.finishedAt || 0))[0] ||
      null;
  return { challenge: challenge ? challengeView(war, challenge) : null,
           battle: battle ? battleView(war, battle, slotId) : null };
}

// ---------- v1.63 versione web iPhone/PWA cross-play ----------
// Stesso identico client dell'APK (public/play.html = copia byte a
// byte di android/assets/index.html): motore e sprite 100%, sul web
// gli sprite PokeAPI arrivano dalla CDN (stessi file dell'APK).
// Servita same-origin: nickname/PIN/codice, stanze max 4, chat,
// classifica, marker e PvP con gli Android sullo stesso server.
const fs163 = require("fs");
const path163 = require("path");
let playHtml163 = null;
function loadPlay163(){
  if(playHtml163) return playHtml163;
  try {
    playHtml163 = fs163.readFileSync(
      path163.join(__dirname, "public", "play.html"));
  } catch(e){ playHtml163 = null; }
  return playHtml163;
}
const ICON163 = Buffer.from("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", "base64");
const MANIFEST163 = JSON.stringify({
  name: "Pokémon: Guerra delle Isole",
  short_name: "Guerra Isole",
  start_url: "/play",
  scope: "/play",
  display: "standalone",
  orientation: "portrait",
  background_color: "#10182e",
  theme_color: "#10182e",
  icons: [{ src: "/play/icon.png", sizes: "512x512",
            type: "image/png", purpose: "any" }]
});
function sendWeb163(res, code, body, type){
  res.writeHead(code, { "Content-Type": type,
    "Cache-Control": "no-cache",
    "Access-Control-Allow-Origin": "*" });
  res.end(body);
}
function handleWeb163(req, res, url){
  if(req.method !== "GET") return false;
  if(url.pathname === "/" || url.pathname === "/play" ||
     url.pathname === "/iphone"){
    const page = loadPlay163();
    if(!page){
      sendWeb163(res, 503,
        "Versione web non inclusa in questo deploy.",
        "text/plain; charset=utf-8");
      return true;
    }
    sendWeb163(res, 200, page, "text/html; charset=utf-8");
    return true;
  }
  if(url.pathname === "/play/manifest.webmanifest"){
    sendWeb163(res, 200, MANIFEST163,
      "application/manifest+json; charset=utf-8");
    return true;
  }
  const ui192 = url.pathname.match(/^\/(ui178|ui187|ui188|ui191|ui203|ui204|ui206|ui208)\/([a-z0-9-]+\.(?:webp|png))$/);
  if(ui192){
    try {
      const asset192 = fs163.readFileSync(
        path163.join(__dirname, "public", ui192[1], ui192[2]));
      res.writeHead(200, {
        "Content-Type": ui192[2].endsWith(".webp") ? "image/webp" : "image/png",
        "Cache-Control": "public, max-age=86400",
        "Access-Control-Allow-Origin": "*" });
      res.end(asset192);
      return true;
    } catch(e){ return false; }
  }
  if(url.pathname === "/play/icon.png"){
    res.writeHead(200, { "Content-Type": "image/png",
      "Cache-Control": "public, max-age=86400",
      "Access-Control-Allow-Origin": "*" });
    res.end(ICON163);
    return true;
  }
  return false;
}

// ---------- HTTP ----------
const buckets = new Map();
function rateLimited(ip, bucket, limit){
  const now = Date.now();
  const key = ip + "|" + (bucket || "std");
  const b = buckets.get(key) || [];
  const recent = b.filter(t => now - t < 60000);
  recent.push(now); buckets.set(key, recent);
  return recent.length > (limit || 120);
}
function send(res, code, obj){
  const body = JSON.stringify(obj);
  res.writeHead(code, { "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Admin-Key",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS" });
  res.end(body);
}
function readBody(req){
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", c => { data += c;
      if(data.length > 1024 * 1024) req.destroy(); });
    req.on("end", () => {
      try { resolve(data ? JSON.parse(data) : {}); }
      catch(e){ reject(e); }
    });
    req.on("error", reject);
  });
}
const validNickPin = (nick, pin) => nick.length >= 2 && pin.length >= 4;


// ---------- v1.73 Mercato Pokemon: annunci reali giocatori ----------
// Vendita catture non utili alla fazione, prezzo scelto, scadenza
// 2 giorni con reso, acquisto atomico/idempotente, denaro al
// venditore come credito da riscuotere (claim+ack, anti-doppione),
// niente leggendari/mitici/Ultracreature. Gli annunci NPC online
// sono simulati dal client come offline (mercato misto incerto).
const RESTRICTED_DEX173=new Set([144,145,146,150,151,243,244,245,249,
  250,251,377,378,379,380,381,382,383,384,385,386,480,481,482,483,484,
  485,486,487,488,489,490,491,492,493,494,638,639,640,641,642,643,644,
  645,646,647,648,649,716,717,718,719,720,721,772,773,785,786,787,788,
  789,790,791,792,793,794,795,796,797,798,799,800,801,802,803,804,805,
  806,807,808,809,888,889,890,891,892,893,894,895,896,897,898,905,1001,
  1002,1003,1004,1007,1008,1014,1015,1016,1017,1024,1025]);
function ensureMarket173(war){
  if(!war.market173||typeof war.market173!=="object")
    war.market173={listings:[],credits:[],returns:[],tx:{}};
  const m=war.market173;
  if(!Array.isArray(m.listings)) m.listings=[];
  if(!Array.isArray(m.credits)) m.credits=[];
  if(!Array.isArray(m.returns)) m.returns=[];
  if(!m.tx||typeof m.tx!=="object") m.tx={};
  return m;
}
function expireMarket173(war){
  const m=ensureMarket173(war); let changed=false;
  for(const l of m.listings){
    if(l.status==="active"&&war.day>l.expiresDay){
      l.status="expired"; changed=true;
      m.returns.push({id:"ret173-"+l.id,slotId:l.sellerSlotId,
        mon:l.mon,listingId:l.id,reason:"scaduto"});
    }
  }
  if(changed) saveDb();
  return m;
}
function marketView173(war,slotId){
  const m=expireMarket173(war);
  const pub=l=>({id:l.id,sellerName:l.sellerName,
    sellerFaction:l.sellerFaction,
    sellerAlliance:allianceOf(war,l.sellerFaction),
    mon:l.mon,price:l.price,suggested:l.suggested,
    createdDay:l.createdDay,expiresDay:l.expiresDay});
  return {listings:m.listings.filter(l=>l.status==="active").map(pub),
    mine:m.listings.filter(l=>l.status==="active"&&
      l.sellerSlotId===slotId).map(pub),
    pendingCredits:m.credits.filter(c=>c.slotId===slotId&&!c.acked),
    pendingReturns:m.returns.filter(r=>r.slotId===slotId&&!r.acked)};
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const parts = url.pathname.split("/").filter(Boolean);
  if(req.method === "OPTIONS") return send(res, 204, {});
  if(handleWeb163(req, res, url)) return;
  // v1.59: presenza realtime (poll 1s) in bucket separato piu'
  // ampio, cosi' non consuma il budget delle altre richieste.
  const isPresence159 = req.method === "POST" &&
    /^\/wars\/[^/]+\/presence$/.test(url.pathname);
  const isPublic164 = url.pathname === "/wars/public" ||
    url.pathname === "/wars/join-public";
  if(rateLimited(req.socket.remoteAddress || "?",
       isPresence159 ? "presence" : isPublic164 ? "public164" : "std",
       isPresence159 ? 600 : isPublic164 ? 60 : 120))
    return send(res, 429, { error: "rate-limit" });
  try {
    catchUpDays();
    if(url.pathname === "/health")
      return send(res, 200, { ok: true, wars: Object.keys(DB.wars).length,
        version: VERSION, storage: storageMode });
    // GET /version — controllo aggiornamenti in-app (v1.55).
    if(req.method === "GET" && url.pathname === "/version")
      return send(res, 200, { ok: true, serverVersion: VERSION,
        latestVersion: LATEST_APK_VERSION,
        latestApkUrl: LATEST_APK_URL,
        notes: LATEST_APK_NOTES,
        webVersion: VERSION, webUrl: "/play" });

    // POST /wars {name, settings:{dungeonMinutes,dayDeadlineHours},
    //   nickname, pin} -> guerra + account creatore senza slot.
    // Senza nickname/pin: comportamento v1.39 (nessun token).
    if(req.method === "POST" && url.pathname === "/wars"){
      const b = await readBody(req);
      const nick = String(b.nickname || "").trim().slice(0, 24);
      const pin = String(b.pin || "");
      const hasAccount = !!(b.nickname || b.pin);
      if(hasAccount && !validNickPin(nick, pin))
        return send(res, 400, { error: "nickname-o-pin" });
      const settings = b.settings || {
        dungeonMinutes: b.dungeonMinutes,
        dayDeadlineHours: b.dayDeadlineHours != null
          ? b.dayDeadlineHours : b.dayLengthHours };
      const war = createWar(b.name, b.dayLengthHours, settings,
        b.visibility === "public" || b.public === true
          ? "public" : "private");
      if(!hasAccount)
        return send(res, 201, { warId: war.id, invite: war.invite,
          state: publicState(war, null) });
      const { token } = createAccount(war, nick, pin, true);
      saveDb();
      return send(res, 201, { warId: war.id, invite: war.invite,
        token, creator: true, slotId: null,
        state: publicState(war, null) });
    }
// GET /wars/public — v1.64 lista partite pubbliche entrade
    // senza codice (private mai elencate, niente dati sensibili).
    if(req.method === "GET" && url.pathname === "/wars/public")
      return send(res, 200, { wars: listPublicWars164() });
    // POST /wars/join-public {warId, nickname, pin} — senza
    // codice, solo se pubblica, non finita e non piena.
    if(req.method === "POST" && url.pathname === "/wars/join-public"){
      const b = await readBody(req);
      const war = DB.wars[String(b.warId || "")];
      if(!war) return send(res, 404, { error: "guerra-non-trovata" });
      ensureWar(war);
      if(war.visibility !== "public")
        return send(res, 403, { error: "guerra-privata" });
      return joinWar164(war, b, res);
    }
    // POST /wars/join {invite, nickname, pin, faction?}
    // Con faction: assegnazione immediata (v1.39). Senza: account
    // in attesa, sceglierà con /choose-faction. Nickname+PIN già
    // noti = recupero dello stesso account/slot con nuovo token.
    if(req.method === "POST" && url.pathname === "/wars/join"){
      const b = await readBody(req);
      const war = Object.values(DB.wars)
        .find(w => w.invite === String(b.invite || "").toUpperCase());
      if(!war) return send(res, 404, { error: "invite-non-valido" });
      return joinWar164(war, b, res);
    }

    if(parts[0] === "wars" && parts[1]){
      const war = DB.wars[parts[1]];
      if(!war) return send(res, 404, { error: "guerra-non-trovata" });
      ensureWar(war);
      const me = authPlayer(war, req);

      if(req.method === "GET" && parts[2] === "state")
        return send(res, 200, publicState(war, me && me.slotId));

      // Squadre fantasma: giocatori veri (escluso chi chiede),
      // filtrabili per alleanza/fazione. team include `full`.
      if(req.method === "GET" && parts[2] === "ghosts"){
        const al = url.searchParams.get("alliance");
        const fac = url.searchParams.get("faction");
        const ghosts = war.slots
          .filter(s => s.kind === "player" && s.team && s.team.length &&
            (!me || s.id !== me.slotId) &&
            (!al || allianceOf(war, s.faction) === al) &&
            (!fac || s.faction === fac))
          .map(s => ({ slotId: s.id, name: s.name, faction: s.faction,
            alliance: allianceOf(war, s.faction), points: s.points,
            team: s.team }));
        return send(res, 200, { ghosts });
      }

      if(!me) return send(res, 401, { error: "token" });
      const account = realAccount(war, me);
      const mySlot = me.slotId ? slotOf(war, me.slotId) : null;

      // POST /wars/:id/choose-faction {faction}
      if(req.method === "POST" && parts[2] === "choose-faction"){
        const b = await readBody(req);
        if(!TYPES.includes(b.faction))
          return send(res, 400, { error: "fazione" });
        if(mySlot){
          if(mySlot.faction === b.faction)
            return send(res, 200, { slotId: mySlot.id,
              state: publicState(war, mySlot.id) });
          return send(res, 409, { error: "fazione-gia-scelta" });
        }
        if(!["lobby", "open"].includes(war.status))
          return send(res, 409, { error: "guerra-chiusa" });
        const slot = assignSlot(war, account, b.faction);
        if(!slot) return send(res, 409, { error: "fazione-piena" });
        saveDb();
        return send(res, 200, { slotId: slot.id,
          state: publicState(war, slot.id) });
      }

      // POST /wars/:id/settings {settings} — solo creatore; vale
      // dal prossimo avanzamento di giornata.
      if(req.method === "POST" && parts[2] === "settings"){
        if(!me.creator) return send(res, 403, { error: "solo-creatore" });
        const b = await readBody(req);
        if(war.status === "lobby"){
          war.settings = sanitizeSettings(b.settings || b, war.settings);
          war.pendingSettings = null;
          war.dayLengthHours = war.settings.dayDeadlineHours;
        } else war.pendingSettings = sanitizeSettings(
          b.settings || b, war.settings);
        saveDb();
        return send(res, 200, { settings: clone(war.settings),
          pendingSettings: clone(war.pendingSettings),
          state: publicState(war, me.slotId) });
      }

// POST /wars/:id/presence {presence} — v1.59 leggero:
      // aggiorna solo la posizione in memoria (niente saveDb a
      // ogni poll) e restituisce solo i giocatori nel campo
      // visivo/cap dungeon (1 alleato + 2 nemici). La sync
      // completa resta il canale per chat/punti/giorno.
      if(req.method === "POST" && parts[2] === "presence"){
        const b = await readBody(req);
        const p = b.presence && typeof b.presence === "object"
          ? b.presence : {};
        const now = storePresence165(war, me, mySlot, p);
        const visible = dungeonVisibleIds(war, me.slotId);
        const partners = new Set(coopPartnerIds165(war, me.slotId));
        const players = war.slots
          .filter(sl => visible.has(sl.id))
          .map(sl => {
            const pres = war.presence[sl.id] || null;
            return { slotId: sl.id, name: sl.name,
              faction: sl.faction,
              alliance: allianceOf(war, sl.faction),
              online: !!(pres && now - (pres.lastSeen || 0) < 25000),
              finished: !!war.finishedBy[sl.id],
              coop165: partners.has(sl.id),
              dungeonVisible: !!(pres && pres.dungeon),
              presence: (() => { const c = pres ? clone(pres) : null;
                if(c && c.dungeon && c.dungeon.day === war.day)
                  c.dungeon.room162 =
                    war.dungeonRooms162.assignments[sl.id] || null;
                return c; })() };
          });
        return send(res, 200, { ok: true, serverNow: now,
          version: VERSION, players,
          coop165: me.slotId ? coopView165(war, me.slotId) : null,
          dungeonRoom162: me.slotId
            ? dungeonRoomInfo162(war, me.slotId) : null });
      }

      // POST /wars/:id/sync {presence, chatSince} — anche pending.
      if(req.method === "POST" && parts[2] === "sync"){
        const b = await readBody(req);
        expireChallenges(war);
        const p = b.presence && typeof b.presence === "object"
          ? b.presence : {};
        storePresence165(war, me, mySlot, p);
        saveDb();
        const since = Number(b.chatSince != null ? b.chatSince
          : b.since) || 0;
        return send(res, 200, { serverNow: Date.now(),
          state: publicState(war, me.slotId),
          chat: mySlot ? visibleChat(war, mySlot, since) : [],
          pvp: myPvp(war, me.slotId) });
      }

      // POST /wars/:id/start — solo creatore, dalla lobby (v1.55).
      // Può avviare anche da solo; idempotente se già avviata.
      if(req.method === "POST" && parts[2] === "start"){
        if(!me.creator) return send(res, 403, { error: "solo-creatore" });
        if(war.status === "finished")
          return send(res, 409, { error: "guerra-chiusa" });
        const started = startWar(war);
        return send(res, 200, { ok: true, started,
          status: war.status, day: war.day,
          state: publicState(war, me.slotId) });
      }

      // POST /wars/:id/advance (solo creatore/admin o test locale)
      if(req.method === "POST" && parts[2] === "advance"){
        if(ADMIN_KEY && req.headers["x-admin-key"] !== ADMIN_KEY)
          return send(res, 403, { error: "admin" });
        const gains = advanceDay(war);
        return send(res, 200, { advanced: !!gains, day: war.day,
          status: war.status,
          topGains: (gains || []).sort((a, b) => b.gain - a.gain).slice(0, 5),
          state: publicState(war, me.slotId) });
      }

      // Da qui in poi serve uno slot (fazione scelta).
      if(!mySlot) return send(res, 409, { error: "scegli-fazione" });

      // POST /wars/:id/day/finish — quando tutti i giocatori veri
      // hanno finito, la giornata avanza subito.
      if(req.method === "POST" && parts[2] === "day" &&
         parts[3] === "finish"){
        if(war.status !== "open")
          return send(res, 409, { error: "guerra-chiusa" });
        war.finishedBy[mySlot.id] = Date.now();
        if(war.presence[mySlot.id])
          war.presence[mySlot.id].dungeon = null;
        const humans = war.slots.filter(s => s.kind === "player");
        let advanced = false;
        if(humans.length >= 1 &&
           humans.every(s => war.finishedBy[s.id]))
          advanced = !!advanceDay(war);
        saveDb();
        return send(res, 200, { finished: true, advanced,
          state: publicState(war, mySlot.id) });
      }




      // POST /wars/:id/tournament — v1.76 Torneo dei Campioni.
      // action: view | report {matchId,winner} | simulate.
      if(parts[2] === "tournament" && req.method === "POST"){
        const b = await readBody(req);
        const action = String(b.action || "view");
        if(war.status !== "finished")
          return send(res, 200, { ok:true, waiting176:true,
            qualification176:qualificationPreview176(war, mySlot.id),
            state:publicState(war, mySlot.id) });
        if(!war.tournament176) createTournament176(war);
        const t = refreshTournament176(war);
        if(action === "view")
          return send(res, 200, { ok:true,
            tournament176:tournamentView176(war, mySlot.id),
            state:publicState(war, mySlot.id) });
        if(t.legacy176 || t.completed)
          return send(res, 409, { error:"torneo-concluso",
            tournament176:tournamentView176(war, mySlot.id),
            state:publicState(war, mySlot.id) });
        if(action === "report"){
          const m = t.matches.find(x => x.id === String(b.matchId || ""));
          if(!m) return send(res, 404, { error:"partita" });
          const a = resolveRef176(m.a, t), bb = resolveRef176(m.b, t);
          const winner = String(b.winner || "");
          if(m.winner){
            if(m.winner === winner)
              return send(res, 200, { ok:true, duplicate:true,
                tournament176:tournamentView176(war, mySlot.id),
                state:publicState(war, mySlot.id) });
            return send(res, 409, { error:"esito-gia-registrato",
              tournament176:tournamentView176(war, mySlot.id),
              state:publicState(war, mySlot.id) });
          }
          if(!a || !bb || (winner !== a && winner !== bb))
            return send(res, 400, { error:"vincitore" });
          const champA = t.champions[a], champB = t.champions[bb];
          if(champA.id131 !== mySlot.id && champB.id131 !== mySlot.id)
            return send(res, 403, { error:"non-sei-un-campione-in-campo" });
          settleMatch176(war, m, winner, "giocata");
          return send(res, 200, { ok:true,
            tournament176:tournamentView176(war, mySlot.id),
            state:publicState(war, mySlot.id) });
        }
        if(action === "simulate"){
          const readyMatches = t.matches.filter(x =>
            matchReady176(x, t));
          const m = readyMatches.find(x => {
            const ra = resolveRef176(x.a, t), rb = resolveRef176(x.b, t);
            return t.champions[ra].kind !== "player" &&
              t.champions[rb].kind !== "player";
          }) || readyMatches[0];
          if(!m) return send(res, 409, { error:"nessuna-partita-pronta" });
          const a = resolveRef176(m.a, t), bb = resolveRef176(m.b, t);
          const humans = [t.champions[a], t.champions[bb]]
            .filter(c => c && c.kind === "player");
          if(humans.length){
            const age = Date.now() - (m.readyAt176 || t.createdAt176 || 0);
            const creatorCan = me.creator && age >= 12 * 3600e3;
            const anyoneCan = age >= 24 * 3600e3;
            if(!creatorCan && !anyoneCan)
              return send(res, 409, {
                error:"campione-reale-deve-giocare",
                detail:"Un campione reale deve giocare la sua " +
                  "partita; il creatore può simularla dopo 12 ore " +
                  "di assenza, chiunque dopo 24 ore.",
                tournament176:tournamentView176(war, mySlot.id),
                state:publicState(war, mySlot.id) });
          }
          simulateMatch176(war, m);
          return send(res, 200, { ok:true,
            tournament176:tournamentView176(war, mySlot.id),
            state:publicState(war, mySlot.id) });
        }
        return send(res, 400, { error:"azione" });
      }

      // POST /wars/:id/market — v1.73 annunci reali giocatori.
      if(parts[2] === "market" && req.method === "POST"){
        const b = await readBody(req);
        const m = expireMarket173(war);
        const action = String(b.action || "view");
        if(action === "view")
          return send(res, 200, Object.assign({ok:true},
            marketView173(war, mySlot.id)));
        if(action === "list"){
          const mon = b.mon, price = Math.round(Number(b.price)||0);
          if(!mon || typeof mon!=="object" || !mon.uid ||
             JSON.stringify(mon).length>30000)
            return send(res,400,{error:"pokemon-non-valido"});
          const dex = Number(mon.marketDex173||mon.sp);
          if(!Number.isInteger(dex)||dex<1||dex>1025)
            return send(res,400,{error:"specie-non-valida"});
          if(RESTRICTED_DEX173.has(dex))
            return send(res,403,{error:"leggendari-non-vendibili"});
          if(!(price>=100&&price<=999999))
            return send(res,400,{error:"prezzo"});
          const dup=m.listings.find(l=>l.mon&&l.mon.uid===mon.uid&&
            (l.status==="active"||l.status==="sold"));
          if(dup){
            if(dup.sellerSlotId===mySlot.id&&dup.status==="active")
              return send(res,200,{ok:true,listingId:dup.id,
                idempotent:true});
            return send(res,409,{error:"gia-in-vendita-o-venduto"});
          }
          if(m.listings.filter(l=>l.status==="active"&&
             l.sellerSlotId===mySlot.id).length>=6)
            return send(res,409,{error:"max-6-annunci"});
          const listing={id:"m173-"+rnd(10),sellerSlotId:mySlot.id,
            sellerName:mySlot.name,sellerFaction:mySlot.faction,
            mon:clone(mon),price:price,
            suggested:Math.round(Number(b.suggested)||price),
            createdDay:war.day,expiresDay:war.day+2,status:"active"};
          m.listings.push(listing); saveDb();
          return send(res,201,{ok:true,listingId:listing.id,
            expiresDay:listing.expiresDay});
        }
        if(action === "buy"){
          const txId=String(b.txId||"");
          if(txId&&m.tx[txId]&&m.tx[txId].buyerSlotId===mySlot.id)
            return send(res,200,Object.assign({ok:true,
              idempotent:true},clone(m.tx[txId].result)));
          const l=m.listings.find(x=>x.id===String(b.listingId||""));
          if(!l||l.status!=="active")
            return send(res,409,{error:"annuncio-non-disponibile"});
          if(l.sellerSlotId===mySlot.id)
            return send(res,409,{error:"tuo-annuncio"});
          l.status="sold"; l.buyerSlotId=mySlot.id; l.soldDay=war.day;
          m.credits.push({id:"cred173-"+l.id,slotId:l.sellerSlotId,
            amount:l.price,listingId:l.id,buyerName:mySlot.name});
          const result={mon:clone(l.mon),price:l.price,
            sellerName:l.sellerName,listingId:l.id};
          if(txId) m.tx[txId]={buyerSlotId:mySlot.id,result:clone(result)};
          saveDb();
          return send(res,200,Object.assign({ok:true},result));
        }
        if(action === "cancel"){
          const l=m.listings.find(x=>x.id===String(b.listingId||""));
          if(!l||l.sellerSlotId!==mySlot.id)
            return send(res,404,{error:"annuncio"});
          if(l.status==="sold")
            return send(res,409,{error:"gia-venduto"});
          if(l.status==="active"){ l.status="cancelled"; saveDb(); }
          return send(res,200,{ok:true,mon:clone(l.mon),
            idempotent:l.status!=="cancelled"});
        }
        if(action === "claim"){
          return send(res,200,{ok:true,
            credits:m.credits.filter(c=>c.slotId===mySlot.id&&!c.acked),
            returns:m.returns.filter(r=>r.slotId===mySlot.id&&!r.acked)});
        }
        if(action === "ack"){
          const ids=new Set((b.ids||[]).map(String));
          for(const c of m.credits)
            if(c.slotId===mySlot.id&&ids.has(c.id)) c.acked=true;
          for(const r of m.returns)
            if(r.slotId===mySlot.id&&ids.has(r.id)) r.acked=true;
          saveDb();
          return send(res,200,{ok:true});
        }
        return send(res,400,{error:"azione-mercato"});
      }

      // POST /wars/:id/coop — comunella alleati v1.65.
      if(parts[2] === "coop" && req.method === "POST"){
        const b = await readBody(req);
        ensureCoop165(war);
        const action = String(b.action || "");
        const myGroup = coopGroupOf165(war, mySlot.id);
        if(action === "invite"){
          const target = slotOf(war, String(b.targetSlotId || ""));
          if(!target || target.kind !== "player" ||
             target.id === mySlot.id)
            return send(res, 409, { error: "target-non-umano" });
          if(allianceOf(war, target.faction) !==
             allianceOf(war, mySlot.faction))
            return send(res, 409, { error: "solo-alleati" });
          const targetGroup = coopGroupOf165(war, target.id);
          if(targetGroup && (!myGroup || targetGroup.id !== myGroup.id))
            return send(res, 409, { error: "gia-in-gruppo" });
          if(myGroup && myGroup.members.length >= COOP_MAX165)
            return send(res, 409, { error: "gruppo-pieno" });
          let inv = war.coop165.invites.find(i =>
            i.status === "pending" && i.from === mySlot.id &&
            i.to === target.id);
          if(!inv){
            inv = { id: "coop-" + rnd(8), from: mySlot.id,
              to: target.id, status: "pending",
              createdAt: Date.now(), expiresAt: Date.now() + 10 * 60e3 };
            war.coop165.invites.push(inv);
          }
          saveDb();
          return send(res, 200, { ok: true, invite: clone(inv),
            coop165: coopView165(war, mySlot.id),
            state: publicState(war, mySlot.id) });
        }
        if(action === "respond"){
          const inv = war.coop165.invites.find(i =>
            i.id === String(b.inviteId || "") && i.to === mySlot.id &&
            i.status === "pending");
          if(!inv) return send(res, 404, { error: "invito" });
          if(!b.accept){
            inv.status = "refused"; inv.respondedAt = Date.now();
            saveDb();
            return send(res, 200, { ok: true, refused: true,
              coop165: coopView165(war, mySlot.id),
              state: publicState(war, mySlot.id) });
          }
          const from = slotOf(war, inv.from);
          if(!from || allianceOf(war, from.faction) !==
             allianceOf(war, mySlot.faction))
            return send(res, 409, { error: "solo-alleati" });
          let group = coopGroupOf165(war, inv.from);
          const mine = coopGroupOf165(war, mySlot.id);
          if(mine && (!group || mine.id !== group.id))
            return send(res, 409, { error: "gia-in-gruppo" });
          if(group && group.members.length >= COOP_MAX165)
            return send(res, 409, { error: "gruppo-pieno" });
          if(!group){
            group = { id: "grp-" + rnd(8),
              members: [inv.from], createdAt: Date.now() };
            war.coop165.groups[group.id] = group;
          }
          if(!group.members.includes(mySlot.id))
            group.members.push(mySlot.id);
          inv.status = "accepted"; inv.respondedAt = Date.now();
          // Stessa stanza oggi: allinea chi non e' ancora assegnato;
          // se entrambi assegnati diversi e una stanza ha posto,
          // sposta l'ultimo arrivato; altrimenti vale da domani.
          ensureDungeonRooms162(war);
          const rooms = war.dungeonRooms162.assignments;
          const memberRooms = group.members.map(id => rooms[id])
            .filter(Boolean);
          if(memberRooms.length){
            const targetRoom = memberRooms[0];
            const used = Object.values(rooms)
              .filter(r => r === targetRoom).length;
            for(const id of group.members){
              if(rooms[id] === targetRoom) continue;
              const curUsed = Object.values(rooms)
                .filter(r => r === targetRoom).length;
              if(curUsed < COOP_MAX165) rooms[id] = targetRoom;
            }
          }
          saveDb();
          return send(res, 200, { ok: true, accepted: true,
            coop165: coopView165(war, mySlot.id),
            state: publicState(war, mySlot.id) });
        }
        if(action === "leave"){
          if(myGroup){
            myGroup.members = myGroup.members
              .filter(id => id !== mySlot.id);
            if(myGroup.members.length < 2)
              delete war.coop165.groups[myGroup.id];
          }
          saveDb();
          return send(res, 200, { ok: true, left: true,
            coop165: coopView165(war, mySlot.id),
            state: publicState(war, mySlot.id) });
        }
        if(action === "help-reward"){
          // Ricompensa aiuto NON duplicata: solo il compagno che ha
          // aiutato riceve +5 pt, una volta per battaglia, cap 30/giorno.
          const partner = slotOf(war, String(b.partnerSlotId || ""));
          const battleKey = String(b.battleKey || "").slice(0, 80);
          if(!partner || !battleKey ||
             !coopPartnerIds165(war, mySlot.id).includes(partner.id))
            return send(res, 409, { error: "non-compagni" });
          const key = "coop-help-" + war.day + "-" + battleKey +
            "-" + partner.id;
          if(war.coop165.helpRewards[key])
            return send(res, 200, { ok: true, duplicate: true });
          const today = Object.keys(war.coop165.helpRewards)
            .filter(k => k.startsWith("coop-help-" + war.day + "-") &&
              k.endsWith("-" + partner.id)).length;
          if(today >= 6)
            return send(res, 200, { ok: true, capped: true });
          war.coop165.helpRewards[key] = Date.now();
          awardPoints(war, partner, 5, key, "coop");
          saveDb();
          return send(res, 200, { ok: true, awarded: 5,
            state: publicState(war, mySlot.id) });
        }
        return send(res, 400, { error: "azione" });
      }

      // Chat: POST {channel:"fazione"|"alleanza"|"globale"|"gruppo", text}
      // La chiave del canale è derivata dal server, mai dal client.
      if(parts[2] === "chat" && req.method === "POST"){
        const b = await readBody(req);
        if(!["fazione", "alleanza", "globale", "gruppo"].includes(b.channel))
          return send(res, 400, { error: "canale" });
        const text = String(b.text || "").trim().slice(0, 300);
        if(!text) return send(res, 400, { error: "testo-vuoto" });
        const now = Date.now();
        if(account.lastChatAt && now - account.lastChatAt < 1500)
          return send(res, 429, { error: "rate-limit",
            retryAfterMs: 1500 - (now - account.lastChatAt) });
        account.lastChatAt = now;
        const alliance = allianceOf(war, mySlot.faction);
        const coopGroup = coopGroupOf165(war, mySlot.id);
        if(b.channel === "gruppo" && !coopGroup)
          return send(res, 409, { error: "nessun-gruppo" });
        const key = b.channel === "fazione"
          ? "fazione:" + mySlot.faction
          : b.channel === "alleanza" ? "alleanza:" + alliance
          : b.channel === "gruppo" ? "gruppo:" + coopGroup.id
          : "globale";
        const msg = { id: "msg-" + rnd(6), ts: now,
          channel: b.channel, channelKey: key, nick: me.nick,
          slotId: mySlot.id, faction: mySlot.faction, alliance, text };
        if(!Array.isArray(war.chat[key])) war.chat[key] = [];
        war.chat[key].push(msg);
        if(war.chat[key].length > 200)
          war.chat[key] = war.chat[key].slice(-200);
        saveDb();
        return send(res, 201, { ok: true, message: msg });
      }
      if(parts[2] === "chat" && req.method === "GET"){
        const since = Number(url.searchParams.get("since")) || 0;
        const chat = visibleChat(war, mySlot, since);
        return send(res, 200, { chat, messages: chat,
          serverNow: Date.now() });
      }

      // POST /wars/:id/team {team:[{sp,level,moves,ability,held,
      //   shiny,full}]} — full = oggetto Pokémon completo (cap 20k).
      if(req.method === "POST" && parts[2] === "team"){
        const b = await readBody(req);
        if(!Array.isArray(b.team) || b.team.length < 1 || b.team.length > 6)
          return send(res, 400, { error: "squadra" });
        const clean = b.team.map(m => {
          m = m && typeof m === "object" ? m : {};
          const entry = {
            sp: clamp(parseInt(m.sp != null ? m.sp
              : (m.full && (m.full.sp != null ? m.full.sp
                 : m.full.species)), 10) || 0, 1, 20000),
            level: clamp(parseInt(m.level, 10) || 5, 1, 100),
            moves: Array.isArray(m.moves)
              ? m.moves.slice(0, 4).map(x => String(x).slice(0, 12)) : [],
            ability: String(m.ability || "").slice(0, 40),
            held: String(m.held || "").slice(0, 40),
            shiny: !!m.shiny
          };
          if(m.full && typeof m.full === "object"){
            try {
              const json = JSON.stringify(m.full);
              if(json && json.length <= 20000)
                entry.full = JSON.parse(json); // via funzioni/undefined
            } catch(e){ /* full non serializzabile: scartato */ }
          }
          return entry;
        }).filter(m => m.sp > 0);
        if(!clean.length) return send(res, 400, { error: "squadra" });
        mySlot.team = clean; saveDb();
        return send(res, 200, { ok: true, size: clean.length,
          team: clean });
      }

      // POST /wars/:id/points {transactions:[{key,delta,source,day}]}
      if(req.method === "POST" && parts[2] === "points"){
        if(war.status !== "open")
          return send(res, 409, { error: "guerra-chiusa" });
        const b = await readBody(req);
        const txs = Array.isArray(b.transactions) ? b.transactions : [];
        if(txs.length > 100)
          return send(res, 400, { error: "troppe-transazioni" });
        const seen = new Set(war.ledger.map(e => e.key));
        // Consumi giornalieri già registrati per questo slot.
        const used = {};
        let usedPos = 0, usedNeg = 0;
        for(const e of war.ledger){
          if(e.slotId !== mySlot.id || e.day !== war.day) continue;
          if(e.delta > 0){ used[e.source] = (used[e.source] || 0) + e.delta;
            usedPos += e.delta; }
          else usedNeg += e.delta;
        }
        const results = [];
        for(const tx of txs){
          const key = String(tx.key || "").slice(0, 80);
          let delta = Math.round(Number(tx.delta) || 0);
          const day = parseInt(tx.day, 10);
          if(!key || !delta){ results.push({ key, status: "invalid" }); continue; }
          if(seen.has(key)){ results.push({ key, status: "duplicate" }); continue; }
          if(day !== war.day){
            results.push({ key, status: day > war.day ? "future-day" : "past-day" });
            continue;
          }
          const source = SOURCE_CAPS[tx.source] !== undefined
            ? tx.source : classifySource(tx.source || tx.reason);
          if(delta > 0){
            const capLeft = Math.min(
              (SOURCE_CAPS[source] || 80) - (used[source] || 0),
              DAILY_POS_CAP - usedPos);
            if(capLeft <= 0){ results.push({ key, status: "cap" }); continue; }
            delta = Math.min(delta, capLeft);
            used[source] = (used[source] || 0) + delta; usedPos += delta;
          } else {
            const capLeft = DAILY_NEG_CAP - usedNeg; // negativo
            if(capLeft >= 0){ results.push({ key, status: "cap" }); continue; }
            delta = Math.max(delta, capLeft); usedNeg += delta;
          }
          mySlot.points = Math.max(0, mySlot.points + delta);
          war.ledger.push({ key, slotId: mySlot.id,
            faction: mySlot.faction,
            alliance: allianceOf(war, mySlot.faction),
            source, delta, day, ts: Date.now() });
          seen.add(key);
          results.push({ key, status: "accepted", delta });
        }
        if(war.ledger.length > 20000)
          war.ledger = war.ledger.slice(-20000);
        saveDb();
        return send(res, 200, { results, myPoints: mySlot.points,
          state: publicState(war, mySlot.id) });
      }

      // ---------- PvP sincrono nel dungeon ----------
      if(parts[2] === "pvp" && req.method === "POST"){
        if(war.status !== "open")
          return send(res, 409, { error: "guerra-non-avviata" });
        expireChallenges(war);
        const b = await readBody(req);
        const now = Date.now();

        if(parts[3] === "challenge"){
          const target = slotOf(war, String(b.targetSlotId || ""));
          if(!target) return send(res, 404, { error: "target" });
          if(target.id === mySlot.id || target.kind !== "player")
            return send(res, 409, { error: "target-non-umano" });
          if(allianceOf(war, target.faction) ===
             allianceOf(war, mySlot.faction))
            return send(res, 409, { error: "stessa-alleanza" });
          const existing = war.pvp.challenges.find(c =>
            c.status === "pending" &&
            pairKey(c.from, c.to) === pairKey(mySlot.id, target.id));
          if(existing)
            return send(res, 200,
              { challenge: challengeView(war, existing) });
          const myPres = war.presence[mySlot.id];
          const tgPres = war.presence[target.id];
          const myD = myPres && myPres.dungeon;
          const tgD = tgPres && tgPres.dungeon;
          if(!myD || !myD.inDungeon || !tgD || !tgD.inDungeon)
            return send(res, 409, { error: "presenza-dungeon" });
          if(myD.day !== tgD.day || myD.floor !== tgD.floor)
            return send(res, 409, { error: "dungeon-diverso" });
          if(myD.day === war.day &&
             assignDungeonRoom162(war, mySlot) !==
             assignDungeonRoom162(war, target))
            return send(res, 409, { error: "stanza-diversa" });
          if(Math.abs(myD.x - tgD.x) + Math.abs(myD.y - tgD.y) > 1)
            return send(res, 409, { error: "troppo-lontano" });
          // Cap v1.54: la sfida è possibile solo tra giocatori
          // reciprocamente visibili in dungeon (max 1 alleato +
          // 2 nemici per giocatore): niente incontri da fuori campo.
          if(!dungeonVisibleIds(war, mySlot.id).has(target.id) ||
             !dungeonVisibleIds(war, target.id).has(mySlot.id))
            return send(res, 409, { error: "fuori-campo-visivo" });
          const busy = id =>
            war.pvp.challenges.some(c => c.status === "pending" &&
              (c.from === id || c.to === id)) ||
            war.pvp.battles.some(x => x.status === "active" &&
              (x.host === id || x.guest === id));
          if(busy(mySlot.id) || busy(target.id))
            return send(res, 409, { error: "pvp-in-corso" });
          const cdUntil = war.pvp.cooldowns[
            pairKey(mySlot.id, target.id)] || 0;
          if(cdUntil > now)
            return send(res, 409, { error: "cooldown",
              cooldownUntil: cdUntil, retryAfterMs: cdUntil - now });
          const challenge = { id: "ch-" + rnd(6), from: mySlot.id,
            to: target.id, status: "pending", createdAt: now,
            expiresAt: now + 45e3, day: war.day };
          war.pvp.challenges.push(challenge);
          saveDb();
          return send(res, 201,
            { challenge: challengeView(war, challenge) });
        }

        if(parts[3] === "respond"){
          const c = war.pvp.challenges
            .find(x => x.id === String(b.challengeId || ""));
          if(!c) return send(res, 404, { error: "sfida-non-trovata" });
          if(c.to !== mySlot.id && c.from !== mySlot.id)
            return send(res, 403, { error: "non-partecipi" });
          if(c.status !== "pending")
            return send(res, 409, { error: "sfida-non-pendente",
              challenge: challengeView(war, c) });
          // Sfidante: confermare = restare in attesa dell'altro;
          // rifiutare = ritirarsi col malus (entrambi devono volere).
          if(c.from === mySlot.id && b.accept)
            return send(res, 200, { challenge: challengeView(war, c),
              waiting: true });
          if(c.from === mySlot.id && !b.accept){
            c.status = "refused"; c.respondedAt = now;
            const target = slotOf(war, c.to);
            awardPoints(war, mySlot,
              -Math.round(15 * momentum145(war,
                allianceOf(war, mySlot.faction)).malusMult),
              "pvp-" + c.id + "-refuse", "pvp");
            if(target) awardPoints(war, target, 10,
              "pvp-" + c.id + "-refuse-bonus", "pvp");
            war.pvp.cooldowns[pairKey(c.from, c.to)] = now + 10 * 60e3;
            saveDb();
            return send(res, 200, { challenge: challengeView(war, c),
              state: publicState(war, mySlot.id) });
          }
          c.respondedAt = now;
          if(!b.accept){
            c.status = "refused";
            const challenger = slotOf(war, c.from);
            awardPoints(war, mySlot,
              -Math.round(15 * momentum145(war,
                allianceOf(war, mySlot.faction)).malusMult),
              "pvp-" + c.id + "-refuse", "pvp");
            if(challenger) awardPoints(war, challenger, 10,
              "pvp-" + c.id + "-refuse-bonus", "pvp");
            war.pvp.cooldowns[pairKey(c.from, c.to)] = now + 10 * 60e3;
            saveDb();
            return send(res, 200, { challenge: challengeView(war, c),
              state: publicState(war, mySlot.id) });
          }
          c.status = "accepted";
          const host = slotOf(war, c.from);
          const battle = { id: "bt-" + rnd(6), host: c.from,
            guest: c.to, day: war.day, turn: 1, status: "active",
            actions: {}, snapshot: null, snapshotTurn: 0,
            teams: { host: clone(host && host.team) || [],
                     guest: clone(mySlot.team) || [] },
            createdAt: now, lastActivityAt: now, winner: null };
          war.pvp.battles.push(battle);
          c.battleId = battle.id;
          saveDb();
          return send(res, 200, { battle: battleView(war, battle,
              mySlot.id),
            challenge: challengeView(war, c),
            state: publicState(war, mySlot.id) });
        }

        const battle = war.pvp.battles
          .find(x => x.id === String(b.battleId || ""));
        if(["action", "snapshot", "finish", "claim-timeout"]
             .includes(parts[3])){
          if(!battle)
            return send(res, 404, { error: "battaglia-non-trovata" });
          if(battle.host !== mySlot.id && battle.guest !== mySlot.id)
            return send(res, 403, { error: "non-partecipi" });
        }

        if(parts[3] === "action"){
          if(battle.status !== "active")
            return send(res, 409, { error: "battaglia-chiusa",
              battle: battleView(war, battle, mySlot.id) });
          const action = b.action && typeof b.action === "object"
            ? b.action : {};
          if(!["move", "switch", "surrender"].includes(action.type))
            return send(res, 400, { error: "azione" });
          const turn = parseInt(b.turn, 10);
          if(action.type !== "surrender" && turn !== battle.turn)
            return send(res, 409, { error: "turno-sbagliato",
              battle: battleView(war, battle, mySlot.id) });
          const otherId = battle.host === mySlot.id
            ? battle.guest : battle.host;
          const bothIn = battle.actions[mySlot.id] &&
            battle.actions[mySlot.id].turn === battle.turn &&
            battle.actions[otherId] &&
            battle.actions[otherId].turn === battle.turn;
          if(bothIn)
            return send(res, 409, { error: "azioni-bloccate",
              battle: battleView(war, battle, mySlot.id) });
          const clean = { type: action.type };
          for(const [k, v] of Object.entries(action)){
            if(k === "type") continue;
            if(typeof v === "string") clean[k] = v.slice(0, 40);
            else if(typeof v === "number" || typeof v === "boolean")
              clean[k] = v;
          }
          if(clean.index != null)
            clean.index = clamp(parseInt(clean.index, 10) || 0, 0, 5);
          battle.actions[mySlot.id] =
            { turn: battle.turn, action: clean, ts: now };
          battle.lastActivityAt = now;
          saveDb();
          return send(res, 200,
            { battle: battleView(war, battle, mySlot.id) });
        }

        if(parts[3] === "snapshot"){
          if(battle.host !== mySlot.id)
            return send(res, 403, { error: "solo-host" });
          if(battle.status !== "active")
            return send(res, 409, { error: "battaglia-chiusa" });
          const turn = parseInt(b.turn, 10) || battle.turn;
          if(turn <= (battle.snapshotTurn || 0))
            return send(res, 200, { ok: true, duplicate: true });
          let state = null;
          try {
            const json = JSON.stringify(b.state != null ? b.state : null);
            if(json && json.length <= 512 * 1024)
              state = JSON.parse(json);
          } catch(e){ return send(res, 400, { error: "snapshot" }); }
          battle.snapshot = state;
          battle.snapshotTurn = turn;
          battle.actions = {};
          if(!(state && state.over)) battle.turn = turn + 1;
          battle.lastActivityAt = now;
          saveDb();
          return send(res, 200, { ok: true,
            battle: battleView(war, battle, mySlot.id) });
        }

        if(parts[3] === "finish"){
          if(battle.status === "finished")
            return send(res, 200, { battle: battleView(war, battle,
                mySlot.id),
              state: publicState(war, mySlot.id) });
          const winnerId = String(b.winnerSlotId || "");
          if(winnerId !== battle.host && winnerId !== battle.guest)
            return send(res, 400, { error: "vincitore" });
          finishBattle(war, battle, winnerId, b.reason);
          return send(res, 200, { battle: battleView(war, battle,
              mySlot.id),
            state: publicState(war, mySlot.id) });
        }

        if(parts[3] === "claim-timeout"){
          if(battle.status !== "active")
            return send(res, 409, { error: "battaglia-chiusa" });
          const otherId = battle.host === mySlot.id
            ? battle.guest : battle.host;
          const otherPres = war.presence[otherId];
          const otherGone = !otherPres ||
            now - (otherPres.lastSeen || 0) > 60e3;
          const myAction = battle.actions[mySlot.id];
          const otherAction = battle.actions[otherId];
          const waitingAction = !!(myAction &&
            myAction.turn === battle.turn &&
            !(otherAction && otherAction.turn === battle.turn) &&
            now - myAction.ts > 90e3);
          if(!((now - battle.lastActivityAt > 90e3 && otherGone) ||
               waitingAction))
            return send(res, 409, { error: "timeout-non-maturo" });
          finishBattle(war, battle, mySlot.id, "timeout");
          return send(res, 200, { ok: true,
            battle: battleView(war, battle, mySlot.id),
            state: publicState(war, mySlot.id) });
        }
      }
    }
    return send(res, 404, { error: "not-found" });
  } catch(e){
    return send(res, 500, { error: "server", detail: String(e.message || e) });
  }
});
if(require.main === module){
  initStorage()
    .then(() => server.listen(PORT, () =>
      console.log("Guerra delle Isole online server :" + PORT +
        " (storage: " + storageMode + ")")))
    .catch(e => { console.error("Avvio fallito:", e.message);
      process.exit(1); });
}
module.exports = { server, createWar, startWar, advanceDay, totals,
  classifySource, SOURCE_CAPS, initStorage, persistNow, catchUpDays,
  ensureWar, sanitizeSettings, publicState, dungeonVisibleIds,
  ensureDungeonRooms162, assignDungeonRoom162, dungeonRoomInfo162,
  DUNGEON_MAX_ALLY, DUNGEON_MAX_ENEMY, DUNGEON_ROOM_CAPACITY,
  listPublicWars164, publicWarSummary164, MAX_HUMANS164,
  ensureCoop165, coopGroupOf165, coopPartnerIds165, coopView165,
  contenders176, champion176, qualificationPreview176,
  createTournament176, tournamentView176, nextReadyMatch176,
  _db: () => DB, _storageMode: () => storageMode };
