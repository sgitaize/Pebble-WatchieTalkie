/**
 * WatchieTalkie2 – Server für die Pebble-App (Walkie-Talkie mit Textnachrichten, Ende-zu-Ende-verschlüsselt)
 *
 * Der Server sieht nur verschlüsselte Nachrichten (NaCl box/secretbox, verschlüsselt auf dem Handy) und Metadaten
 * (wer mit wem, wann). Öffentliche Schlüssel der Nutzer verteilt er an Kontakte und Gruppenmitglieder.
 *
 * Ohne Abhängigkeiten (nur Node-Standardmodule, Node ≥ 18). Daten liegen als JSON in data/db.json.
 * Jeder kann seinen eigenen Server betreiben; die App lässt die Server-Adresse in den Einstellungen ändern.
 *
 * Umgebungsvariablen (alle optional):
 *   PORT              Port ohne Passenger (Standard 3000)
 *   REGISTER_CODE     wenn gesetzt: Registrierung nur mit diesem Code (privater Server für Freunde)
 *   MAX_USERS         Obergrenze Konten (Standard 1000)
 *   HISTORY_MAX       Nachrichten je Chat (Standard 50)
 *   HISTORY_DAYS      Nachrichten älter als … Tage werden gelöscht (Standard 30)
 *   TIMELINE_API      Timeline-Dienst für Benachrichtigungen (Standard https://timeline-api.rebble.io, "off" = aus)
 *   NTFY_URL          vorgeschlagener ntfy-Server für Handy-Benachrichtigungen (Standard https://ntfy.sh, "off" = ntfy aus)
 *   PUSHOVER_TOKEN    Pushover-Anwendungstoken des Servers (optional; sonst trägt jeder Nutzer sein eigenes ein)
 *   SERVER_NAME       Anzeigename des Servers (Standard "WatchieTalkie2")
 *   DONATE_URL        Spendenlink auf der Info-Seite (Standard: Projekt-Spendenlink, "off" = ausblenden)
 *   VOICE             "off" = keine Sprachnachrichten (Audio) annehmen
 *   ADMIN_KEY         Schlüssel für die Betreiber-Seite /admin (alternativ SHA-256 davon in data/admin-key; ohne = keine Admin-Seite)
 *   AUDIO_TOTAL_MB    Obergrenze für alle Sprachnachrichten auf der Platte (Standard 500)
 *   REPORT_NTFY       ntfy-Thema oder https-Adresse, an die Meldungen (Melden-Knopf) gehen (alternativ Datei data/report-ntfy)
 */
'use strict';
const http = require('http');
const https = require('https');
const net = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dns = require('dns');

/* Log-Datei für Hosting ohne Shell (per FTP lesbar): logs/app.log, höchstens 120 Zeilen/min, ab 2 MB rotiert */
const LOG_FILE = path.join(__dirname, 'logs', 'app.log');
let logMin = 0, logCount = 0;
function logLine(level, args) {
  const min = Math.floor(Date.now() / 60000);
  if (min !== logMin) { logMin = min; logCount = 0; }
  if (++logCount > 120) return;
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    try { if (fs.statSync(LOG_FILE).size > 2 * 1024 * 1024) fs.renameSync(LOG_FILE, LOG_FILE + '.1'); } catch (e) { /* neu */ }
    const text = args.map((a) => (a instanceof Error ? a.stack : typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
    fs.appendFileSync(LOG_FILE, new Date().toISOString() + ' ' + level + ' ' + text + '\n');
  } catch (e) { /* Log ist Nebensache */ }
}
const origLog = console.log, origErr = console.error;
console.log = (...a) => { logLine('INFO', a); origLog(...a); };
console.error = (...a) => { logLine('ERROR', a); origErr(...a); };

const VERSION = '1.14.0';
const ROOT = __dirname;
const DATA = path.join(ROOT, 'data');
const DB_FILE = path.join(DATA, 'db.json');
const PORT = Number(process.env.PORT) || 3000;
const REGISTER_CODE = process.env.REGISTER_CODE || '';
const MAX_USERS = Number(process.env.MAX_USERS) || 1000;
const HISTORY_MAX = Math.min(500, Number(process.env.HISTORY_MAX) || 50);
const HISTORY_DAYS = Number(process.env.HISTORY_DAYS) || 30;
const TIMELINE_API = process.env.TIMELINE_API || 'https://timeline-api.rebble.io';
const NTFY_URL = process.env.NTFY_URL || 'https://ntfy.sh';
const PUSHOVER_TOKEN = process.env.PUSHOVER_TOKEN || '';
const SERVER_NAME = (process.env.SERVER_NAME || 'WatchieTalkie2').slice(0, 40);
const DONATE_URL = process.env.DONATE_URL === 'off' ? '' : (process.env.DONATE_URL || 'https://www.paypal.com/donate/?hosted_button_id=LGAZB9PR4YV5L');
const POLL_WAIT_MAX = 25;      // Sekunden, die /v1/poll auf Neues wartet (Long-Polling spart Akku)

const TEXT_MAX = 300;          // Zeichen je Nachricht
const GROUP_MAX = 20;          // Mitglieder je Gruppe
const GROUPS_PER_USER = 20;
const CONTACTS_MAX = 200;
const ALIASES_MAX = 3;                // Zweitnamen je Konto (Einladungen an einen Zweitnamen landen beim Hauptkonto)
const BODY_MAX = 32768;
/* Sprachnachrichten (Audio, Ende-zu-Ende-verschlüsselt): 8 kHz IMA-ADPCM = 4000 Byte/s, höchstens AUDIO_SEC Sekunden */
const AUDIO_SEC = process.env.VOICE === 'off' ? 0 : 30;
const AUDIO_B64_MAX = Math.ceil((AUDIO_SEC * 4000 + 64) / 3) * 4;
const AUDIO_DIR = path.join(DATA, 'audio');
const AUDIO_TOTAL = (Number(process.env.AUDIO_TOTAL_MB) || 500) * 1024 * 1024;   // alle Audiodateien zusammen (Platte schützen)
const AUDIO_USER_DAY = 15 * 1024 * 1024;   // je Konto und Tag (≈ 90 volle 30-s-Nachrichten)
const NAME_HOLD_DAYS = HISTORY_DAYS;       // Name eines gelöschten Kontos / entfernter Zweitname bleibt so lange gesperrt
const IDLE_DAYS = 30;                      // Konten ohne Kontakte/Gruppen, so lange nicht benutzt, werden entfernt
const NAME_RE = /^[a-z0-9][a-z0-9_]{2,15}$/;
const RESERVED = new Set(['admin', 'administrator', 'root', 'system', 'support', 'server', 'watchietalkie', 'watchietalkie2', 'psst', 'pebble', 'rebble',
  'null', 'undefined', 'constructor', 'prototype', 'hasownproperty', 'tostring', 'valueof']);
const B64 = /^[A-Za-z0-9+/]+={0,2}$/;
const DEFAULT_CFG = { qr: ['OK', 'On my way', 'Call me', 'Later', 'Yes', 'No', 'Thanks!'], vibe: true, notify: true, beep: true };

/* ------------------------------------------------------------ Speicher -- */
/* Alle Nachschlage-Tabellen ohne Prototyp: Namen wie "constructor" oder "__proto__" können nichts manipulieren */
const dict = (o) => Object.assign(Object.create(null), o || {});
function loadDb() {
  const d = { seq: 0, users: dict(), groups: dict(), chats: dict(), freed: dict(), reports: [], stats: { messages: 0, voice: 0, audio: 0, since: Date.now(), days: dict() } };
  try {
    const j = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    d.seq = Number(j.seq) || 0;
    if (j.stats) d.stats = { messages: Number(j.stats.messages) || 0, voice: Number(j.stats.voice) || 0, audio: Number(j.stats.audio) || 0, since: Number(j.stats.since) || Date.now(),
      days: dict(j.stats.days && typeof j.stats.days === 'object' ? j.stats.days : {}) };
    for (const n of Object.keys(j.users || {})) { const u = j.users[n]; u.contacts = dict(u.contacts); u.read = dict(u.read); d.users[n] = u; }
    d.groups = dict(j.groups); d.chats = dict(j.chats); d.freed = dict(j.freed);
    d.reports = Array.isArray(j.reports) ? j.reports.slice(-200) : [];
  } catch (e) { if (e.code !== 'ENOENT') console.error('db.json nicht lesbar', e.message); }
  return d;
}
let db = loadDb();
const byToken = new Map();            // Token-Hash → Name
const byAlias = new Map();            // Zweitname → Hauptname
function reindex() {
  byToken.clear(); byAlias.clear();
  for (const n in db.users) { byToken.set(db.users[n].th, n); for (const a of db.users[n].aliases || []) byAlias.set(a, n); }
}
reindex();
let saveTimer = null;
function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(flush, 500);
}
function flush() {
  clearTimeout(saveTimer); saveTimer = null;
  try {
    fs.mkdirSync(DATA, { recursive: true });
    const tmp = DB_FILE + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, DB_FILE);
  } catch (e) { console.error('Speichern fehlgeschlagen', e.message); }
  sweepAudio();
}
/* Audiodateien liegen nicht in db.json (die bei jedem Speichern ganz geschrieben wird), sondern als data/audio/<id>.b64.
   Dateien, zu denen keine Nachricht mehr gehört (Verlauf gekürzt, gelöscht, Konto weg), werden hier entfernt – höchstens einmal je Minute. */
let sweepAt = 0, sweepTimer = null;
function sweepAudio() {
  if (sweepTimer) return;
  const wait = Math.max(0, sweepAt + 60000 - Date.now());
  sweepTimer = setTimeout(() => {
    sweepTimer = null; sweepAt = Date.now();
    let files;
    try { files = fs.readdirSync(AUDIO_DIR); } catch (e) { return; }
    const keep = new Set();
    for (const k in db.chats) for (const m of db.chats[k].msgs) if (m.a) keep.add(m.id + '.b64');
    let total = 0;
    for (const f of files) {
      if (!keep.has(f)) { try { fs.unlinkSync(path.join(AUDIO_DIR, f)); } catch (e) { /* egal */ } continue; }
      try { total += fs.statSync(path.join(AUDIO_DIR, f)).size; } catch (e) { /* egal */ }
    }
    audioBytes = total;
  }, wait);
  sweepTimer.unref();
}
/* Belegter Platz aller Audiodateien (beim Start gezählt, beim Aufräumen neu bestimmt, beim Speichern hochgezählt) */
let audioBytes = 0;
try { for (const f of fs.readdirSync(AUDIO_DIR)) audioBytes += fs.statSync(path.join(AUDIO_DIR, f)).size; } catch (e) { /* noch keine */ }
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { if (saveTimer) flush(); process.exit(0); });
process.on('uncaughtException', (e) => { console.error('Unerwarteter Fehler', e); if (saveTimer) flush(); process.exit(1); });

const now = () => Date.now();
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const dmKey = (a, b) => 'd:' + (a < b ? a + '|' + b : b + '|' + a);
/* System-Chat "WatchieTalkie": nur lesbar, enthält Testnachrichten des Servers (fester Klartext, keine Nutzerdaten) */
const SYSTEM = 'watchietalkie';
const SYS_CID = 'u.' + SYSTEM;
const sysKey = (name) => 's:' + name;
const cleanText = (s, max) => String(s == null ? '' : s).replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').trim().slice(0, max);

function newUser(name, token) {
  return { name, th: sha(token), created: now(), seen: now(), cfg: JSON.parse(JSON.stringify(DEFAULT_CFG)),
    contacts: dict(), blocked: [], groups: [], ginv: [], read: dict(), tl: '', pk: '' };
}
function userByToken(req) {
  const m = /^Bearer\s+([a-f0-9]{64})$/i.exec(req.headers.authorization || '');
  if (!m) return null;
  const n = byToken.get(sha(m[1].toLowerCase()));
  return n ? db.users[n] || null : null;
}
/* Chat-IDs nach außen: "u.<name>" (Direktchat) oder "g.<gruppe>" */
function chatAccess(u, cid) {
  const m = /^([ug])\.([a-z0-9_]{3,16})$/.exec(String(cid || ''));
  if (!m) return null;
  if (m[1] === 'u') {
    if (m[2] === SYSTEM) return db.chats[sysKey(u.name)] ? { key: sysKey(u.name), to: [], cid, sys: true } : null;
    if (u.contacts[m[2]] !== 'ok') return null;
    return { key: dmKey(u.name, m[2]), to: [m[2]], cid };
  }
  const g = db.groups[m[2]];
  if (!g || !g.members.includes(u.name)) return null;
  return { key: 'g:' + g.id, to: g.members.filter((x) => x !== u.name), cid, group: g };
}
function chatOf(key) { return db.chats[key] || (db.chats[key] = { msgs: [] }); }
function chatTitle(u, cid) {
  if (cid === SYS_CID) return 'WatchieTalkie';
  if (cid[0] === 'u') return cid.slice(2);
  const g = db.groups[cid.slice(2)];
  return g ? g.title : cid;
}
/* Nachrichten von Leuten, die u blockiert hat, sieht u nicht (wichtig für gemeinsame Gruppen) */
const visible = (u, m) => !u.blocked.includes(m.f);
function chatList(u) {
  const out = [];
  for (const n in u.contacts) if (u.contacts[n] === 'ok') out.push('u.' + n);
  for (const gid of u.groups) if (db.groups[gid]) out.push('g.' + gid);
  if (db.chats[sysKey(u.name)]) out.push(SYS_CID);
  return out.map((cid) => {
    const a = chatAccess(u, cid);
    const msgs = ((a && db.chats[a.key] && db.chats[a.key].msgs) || []).filter((m) => visible(u, m));
    const last = msgs[msgs.length - 1];
    const rd = u.read[a ? a.key : ''] || 0;
    return { id: cid, title: chatTitle(u, cid), group: cid[0] === 'g', unread: msgs.filter((x) => x.id > rd && x.f !== u.name).length,
      last: last ? msgView(last, u.name) : null };
  }).sort((x, y) => ((y.last ? y.last.ts : 0) - (x.last ? x.last.ts : 0)) || x.title.localeCompare(y.title));
}
function meView(u) {
  const c = { ok: [], out: [], in: [] };
  for (const n in u.contacts) c[u.contacts[n]].push(n);
  return { name: u.name, aliases: (u.aliases || []).slice(), cfg: u.cfg, contacts: c.ok.sort(), invitesOut: c.out.sort(), invitesIn: c.in.sort(), blocked: u.blocked.slice().sort(),
    groups: u.groups.filter((g) => db.groups[g]).map((g) => groupView(db.groups[g])),
    groupInvites: u.ginv.filter((g) => db.groups[g]).map((g) => groupView(db.groups[g])),
    timeline: !!u.tl, pubKey: u.pk || '', dev: u.dev || null, server: serverInfo(),
    pauseLeft: Math.max(0, Math.ceil(((u.pushOff || 0) - now()) / 60000)) };   // Minuten, bis die Push-Pause endet
}
/* Nachricht für einen Leser: nur sein eigener Schlüsselumschlag */
function msgView(m, reader) {
  const v = { id: m.id, f: m.f, ts: m.ts, e: m.e ? { v: m.e.v, n: m.e.n, c: m.e.c, k: m.e.k[reader] || null } : null };
  if (m.t) v.t = m.t;                        // nur Systemnachrichten haben Klartext
  if (m.v) v.v = 1;                          // per Diktat (Spracherkennung) erstellt
  if (m.a) v.a = m.a;                        // Sprachnachricht: Größe der verschlüsselten Audiodaten in Byte
  return v;
}
/* Verschlüsselte Nachricht prüfen: {v:1, n:Nonce, c:Chiffretext, k:{name: Umschlag}} – Klartext wird nicht angenommen */
function cleanEnc(e, names) {
  if (!e || typeof e !== 'object' || e.v !== 1) fail(400, 'Nachricht muss verschlüsselt sein – bitte App aktualisieren');
  const ok = (s, min, max) => typeof s === 'string' && s.length >= min && s.length <= max && B64.test(s);
  if (!ok(e.n, 32, 32) || !ok(e.c, 24, 2400) || !e.k || typeof e.k !== 'object') fail(400, 'Ungültige verschlüsselte Nachricht');
  const k = dict();
  for (const n of names) if (Object.prototype.hasOwnProperty.call(e.k, n) && ok(e.k[n], 60, 140)) k[n] = e.k[n];
  if (!Object.keys(k).length) fail(400, 'Nachricht ohne Empfänger-Schlüssel');
  return { v: 1, n: e.n, c: e.c, k };
}
function groupView(g) { return { id: g.id, title: g.title, owner: g.owner, members: g.members.slice(), invited: g.invited.slice() }; }
function serverInfo() {
  return { donate: DONATE_URL, name: SERVER_NAME, version: VERSION, registration: REGISTER_CODE ? 'code' : 'open', historyMax: HISTORY_MAX, historyDays: HISTORY_DAYS, textMax: TEXT_MAX, audioSec: AUDIO_SEC,
    ntfy: NTFY_URL === 'off' ? '' : NTFY_URL, pushoverToken: !!PUSHOVER_TOKEN };
}

/* Tageszähler für die Zeitleiste der Info-Seite (UTC-Tage, nur die letzten 60 Tage bleiben) */
function dayStats(day) {
  const days = db.stats.days;
  if (!days[day]) {
    days[day] = { m: 0, v: 0, a: 0 };
    const keys = Object.keys(days).sort();
    while (keys.length > 60) delete days[keys.shift()];
  }
  return days[day];
}
function lastDays(n) {
  const out = [];
  for (let i = n - 1; i >= 0; i--) {
    const day = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10), d = db.stats.days[day] || {};
    out.push({ day, messages: d.m || 0, voice: d.v || 0, audio: d.a || 0 });
  }
  return out;
}
/* Nachricht speichern und Empfänger benachrichtigen */
function postMessage(u, a, e, voice, audio) {
  const ch = chatOf(a.key);
  const msg = { id: ++db.seq, f: u.name, e, ts: now() };
  if (voice) msg.v = 1;
  if (audio) {
    fs.mkdirSync(AUDIO_DIR, { recursive: true });
    fs.writeFileSync(path.join(AUDIO_DIR, msg.id + '.b64'), audio);
    audioBytes += audio.length;
    msg.a = Buffer.byteLength(audio, 'base64');
  }
  ch.msgs.push(msg);
  if (ch.msgs.length > HISTORY_MAX) ch.msgs.splice(0, ch.msgs.length - HISTORY_MAX);
  u.read[a.key] = msg.id;
  if (!u.test) {
    db.stats.messages++; if (voice) db.stats.voice++; if (audio) db.stats.audio++;
    const d = dayStats(new Date().toISOString().slice(0, 10));
    d.m++; if (voice) d.v++; if (audio) d.a++;
  }
  save();
  for (const n of a.to) wake(n);
  for (const n of a.to) {
    const r = db.users[n];
    if (r && !r.blocked.includes(u.name)) notifyClosed(r, u, a, msg);
  }
  return msg;
}

/* ------------------------------------------------ Timeline-Benachrichtigung -- */
/* Die Pebble-App liefert je Nutzer einen Timeline-Token (nur bei Installation über den App-Store).
   Damit legt der Server einen Pin mit Benachrichtigung an – die Uhr meldet sich auch bei geschlossener App. */
let pushesSent = [];
/* Notbremse gegen Fluten: je Empfänger höchstens 30 Pushes in 10 min (Spam an eine Person blockiert nicht alle anderen),
   insgesamt höchstens 600/min */
function pushBudget(r) {
  if (r && limited('push:' + r.name, 30, 600000)) return false;
  const t = now();
  pushesSent = pushesSent.filter((x) => t - x < 60000);
  if (pushesSent.length > 600) return false;
  pushesSent.push(t);
  return true;
}
/* Ausgehende Anfragen an vom Nutzer gewählte Server (eigener ntfy): nur an öffentliche Adressen.
   Die Prüfung sitzt in der DNS-Auflösung der Verbindung selbst – auch ein Name, der auf 127.0.0.1 o. Ä. zeigt, kommt nicht durch. */
const BLOCKED_NETS = new net.BlockList();
for (const [a, p] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]]) BLOCKED_NETS.addSubnet(a, p, 'ipv4');
for (const [a, p] of [['::', 127], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['64:ff9b::', 96], ['2001:db8::', 32]]) BLOCKED_NETS.addSubnet(a, p, 'ipv6');
function publicIp(ip, family) {
  const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (m) return !BLOCKED_NETS.check(m[1], 'ipv4');
  return !BLOCKED_NETS.check(ip, family === 6 || ip.includes(':') ? 'ipv6' : 'ipv4');
}
function publicLookup(host, opts, cb) {
  if (typeof opts === 'function') { cb = opts; opts = {}; }
  dns.lookup(host, Object.assign({}, opts, { all: true }), (err, list) => {
    if (err) return cb(err);
    const ok = (list || []).filter((x) => publicIp(x.address, x.family));
    if (!ok.length) return cb(Object.assign(new Error('Adresse nicht öffentlich: ' + host), { code: 'EPRIVATE' }));
    if (opts && opts.all) return cb(null, ok);
    cb(null, ok[0].address, ok[0].family);
  });
}
/* Benachrichtigung bei geschlossener App: Timeline-Pin (nur Rebble-App) und/oder Handy-Benachrichtigung
   (ntfy, Telegram-Bot oder Pushover – der Nutzer wählt in den Einstellungen). Die Core-App holt keine
   Timeline-Pins vom Server ab. Inhalt immer nur „New message: <Absender>“ bzw. Kontaktanfrage, nie der Nachrichtentext. */
function notifyClosed(r, u, a, msg) {
  if (r.cfg.notify === false) return;
  const title = a.group ? a.group.title + ': ' + u.name : u.name;
  if (r.tl) pushPin(r, title, msg);
  /* Ruhefenster (cfg.pushGap Minuten): nach einer Handy-Benachrichtigung keine weitere für Nachrichten */
  if (a.sys) return pushPhone(r, 'New message: ' + title);                 // Testnachricht: Ruhefenster gilt nicht
  if (r.cfg.pushGap && now() - (r.pushLast || 0) < r.cfg.pushGap * 60000) return;
  if (pushPhone(r, 'New message: ' + title)) r.pushLast = now();
}
/* Nur Handy-Benachrichtigung (z. B. Kontaktanfrage) über den gewählten Dienst */
function pushPhone(r, text) {
  if (r.cfg.notify === false || (r.pushOff || 0) > now()) return false;   // pushOff: Pause per Taste auf der Uhr
  const c = r.cfg;
  const push = c.push !== undefined ? c.push : (c.ntfy ? 'ntfy' : '');   // Konten aus 1.3.0 kannten nur ntfy
  if (push === 'ntfy' && c.ntfy && NTFY_URL !== 'off')
    return httpsPost('ntfy', r, (c.ntfyUrl || NTFY_URL) + '/' + c.ntfy, text, Object.assign(
      { 'Content-Type': 'text/plain; charset=utf-8', Title: 'WatchieTalkie2', Tags: 'speech_balloon' }, ntfyAuth(c)));
  if (push === 'telegram' && c.tgBot && c.tgChat)
    return httpsPost('Telegram', r, 'https://api.telegram.org/bot' + c.tgBot + '/sendMessage',
      JSON.stringify({ chat_id: c.tgChat, text: '\ud83d\udcac WatchieTalkie2 \u2013 ' + text }), { 'Content-Type': 'application/json' });
  if (push === 'pushover' && c.poUser && (c.poToken || PUSHOVER_TOKEN))
    return httpsPost('Pushover', r, 'https://api.pushover.net/1/messages.json',
      new URLSearchParams({ token: c.poToken || PUSHOVER_TOKEN, user: c.poUser, title: 'WatchieTalkie2', message: text }).toString(),
      { 'Content-Type': 'application/x-www-form-urlencoded' });
  return false;
}
/* Zugangsdaten für einen geschützten ntfy-Server: mit Benutzername Basic-Auth, ohne nur Zugangstoken (Bearer tk_…) */
function ntfyAuth(c) {
  if (!c.ntfyPass) return {};
  return { Authorization: c.ntfyUser ? 'Basic ' + Buffer.from(c.ntfyUser + ':' + c.ntfyPass, 'utf8').toString('base64') : 'Bearer ' + c.ntfyPass };
}
/* Ausgehender Push. Liefert ein Promise (lehnt nie ab) mit {ok, status} oder {ok:false, error}, damit der
   Test-Knopf zeigen kann, was der Dienst geantwortet hat; normale Benachrichtigungen warten nicht darauf. */
function httpsPost(what, r, url, body, headers) {
  return new Promise((resolve) => {
    const done = (x) => { if (!x.ok) console.error(what, x.status || x.error, 'für', r.name); resolve(x); };
    if (!pushBudget(r)) return done({ ok: false, error: 'limit' });
    try {
      const u = new URL(url), host = u.hostname.replace(/^\[|\]$/g, '');
      if (net.isIP(host) && !publicIp(host, net.isIP(host))) return done({ ok: false, error: 'private' });
      const req = https.request(u, { method: 'POST', timeout: 10000, lookup: publicLookup,
        headers: Object.assign({ 'Content-Length': Buffer.byteLength(body) }, headers) }, (res) => {
        res.resume();
        done(res.statusCode < 300 ? { ok: true, status: res.statusCode } : { ok: false, status: res.statusCode });
      });
      req.on('error', (e) => {
        if (e.code === 'ETIMEOUT') return done({ ok: false, error: 'timeout' });
        console.error(what, e.message);
        done({ ok: false, error: e.code === 'EPRIVATE' ? 'private' : /^(ENOTFOUND|EAI_AGAIN)$/.test(e.code) ? 'dns'
          : e.code === 'ECONNREFUSED' ? 'refused' : /CERT|SSL|TLS/i.test(e.code || '') ? 'tls' : 'network' });
      });
      req.on('timeout', () => req.destroy(Object.assign(new Error('Zeitüberschreitung'), { code: 'ETIMEOUT' })));
      req.end(body);
    } catch (e) { console.error(what, e.message); done({ ok: false, error: 'network' }); }
  });
}
/* Telegram: Chat-ID aus der letzten Nachricht an den eigenen Bot holen (Nutzer schreibt dem Bot vorher „/start“) */
function telegramChat(bot) {
  return new Promise((resolve) => {
    const req = https.get('https://api.telegram.org/bot' + bot + '/getUpdates?limit=20', { timeout: 10000 }, (res) => {
      let d = ''; res.setEncoding('utf8');
      res.on('data', (x) => { if (d.length < 200000) d += x; });
      res.on('end', () => {
        try {
          const j = JSON.parse(d);
          if (!j.ok) return resolve({ error: 'bot' });
          const m = j.result.map((x) => x.message || x.edited_message).filter((x) => x && x.chat).pop();
          resolve(m ? { chat: String(m.chat.id) } : { error: 'nochat' });
        } catch (e) { resolve({ error: 'bot' }); }
      });
    });
    req.on('error', () => resolve({ error: 'net' }));
    req.on('timeout', () => req.destroy());
  });
}
function pushPin(r, title, msg) {
  if (TIMELINE_API === 'off' || !pushBudget(r)) return;
  const layout = { type: 'genericPin', title, body: 'New message', tinyIcon: 'system://images/GENERIC_EMAIL' };
  const pin = { id: 'wt-' + msg.id + '-' + r.name, time: new Date(msg.ts).toISOString(), layout,
    createNotification: { layout: { type: 'genericNotification', title, body: 'New message', tinyIcon: 'system://images/GENERIC_EMAIL' } },
    actions: [{ title: 'Reply', type: 'openWatchApp', launchCode: 1 }] };
  const body = JSON.stringify(pin);
  try {
    const url = new URL(TIMELINE_API.replace(/\/$/, '') + '/v1/user/pins/' + encodeURIComponent(pin.id));
    const req = https.request(url, { method: 'PUT', timeout: 10000,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'X-User-Token': r.tl } }, (res) => {
      res.resume();
      if (res.statusCode === 410 || res.statusCode === 403) { r.tl = ''; save(); }   // Token ungültig → nicht weiter versuchen
      console.log('Timeline', res.statusCode, 'für', r.name);
    });
    req.on('error', (e) => console.error('Timeline', e.message));
    req.on('timeout', () => req.destroy());
    req.end(body);
  } catch (e) { console.error('Timeline', e.message); }
}

/* Testnachricht: kommt über denselben Weg wie echte Nachrichten (Polling + Timeline-Pin).
   Mit Verzögerung kann man die App vorher schließen und so die Benachrichtigung prüfen. */
function systemMessage(u, text) {
  const a = { key: sysKey(u.name), to: [], cid: SYS_CID, sys: true };
  const ch = chatOf(a.key);
  const msg = { id: ++db.seq, f: SYSTEM, t: text, ts: now() };
  ch.msgs.push(msg);
  if (ch.msgs.length > 10) ch.msgs.splice(0, ch.msgs.length - 10);
  save();
  wake(u.name);
  const push = notifyClosed(u, { name: 'WatchieTalkie' }, a, msg);
  return { msg, push };
}

/* ------------------------------------------------------------- Grenzen -- */
const buckets = new Map();
function limited(key, max, windowMs, peek) {     // peek: nur prüfen, nicht mitzählen
  const t = now();
  const l = (buckets.get(key) || []).filter((x) => t - x < windowMs);
  if (l.length >= max) { buckets.set(key, l); return true; }
  if (peek) return false;
  l.push(t); buckets.set(key, l);
  return false;
}
setInterval(() => { const t = now(); for (const [k, l] of buckets) if (!l.length || t - l[l.length - 1] > 3600000) buckets.delete(k); }, 600000).unref();
const PRIVATE_IP = /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1$|fc|fd|fe80:|::ffff:127\.|unix|$)/i;
function clientIp(req) {
  const xf = String(req.headers['x-forwarded-for'] || '').split(',').map((x) => x.trim()).filter(Boolean);
  for (let i = xf.length - 1; i >= 0; i--) if (!PRIVATE_IP.test(xf[i])) return xf[i].slice(0, 64);
  const xr = String(req.headers['x-real-ip'] || '').trim();
  if (xr && !PRIVATE_IP.test(xr)) return xr.slice(0, 64);
  return String((req.socket && req.socket.remoteAddress) || '');
}

/* Aufräumen: alte Nachrichten, verwaiste Chats, lange unbeantwortete Einladungen */
function cleanup() {
  for (const n in db.freed) if (db.freed[n].until < now()) delete db.freed[n];
  /* Verwaiste Konten (nie Kontakte, Einladungen, Gruppen, Zweitnamen; lange nicht benutzt) geben Namen und Platz frei –
     bremst massenhaft angelegte Konten, die MAX_USERS füllen würden */
  const idle = now() - IDLE_DAYS * 86400000;
  for (const n in db.users) {
    const u = db.users[n];
    if (u.created < idle && u.seen < idle && !Object.keys(u.contacts).length && !u.groups.length && !u.ginv.length && !(u.aliases || []).length) {
      console.log('Ungenutztes Konto entfernt', n); deleteUser(u, true);
    }
  }
  const cut = now() - HISTORY_DAYS * 86400000;
  for (const k in db.chats) {
    const ch = db.chats[k];
    ch.msgs = ch.msgs.filter((m) => m.ts >= cut).slice(-HISTORY_MAX);
    if (!ch.msgs.length) delete db.chats[k];
  }
  save();
}
setInterval(cleanup, 3600000).unref();

/* ----------------------------------------------------------------- API -- */
class ApiError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const fail = (status, msg) => { throw new ApiError(status, msg); };
function needName(n) {
  n = String(n || '').trim().toLowerCase();
  if (!NAME_RE.test(n)) fail(400, 'Ungültiger Name (3–16 Zeichen: a–z, 0–9, _)');
  return n;
}
/* Name oder Zweitname → Konto */
function userByName(n) { return db.users[n] || db.users[byAlias.get(n)] || null; }
/* by: wer den Namen will – der frühere Besitzer eines entfernten Zweitnamens darf ihn sofort zurückholen */
const nameTaken = (n, by) => RESERVED.has(n) || !!db.users[n] || byAlias.has(n) || (!!db.freed[n] && db.freed[n].until > now() && db.freed[n].by !== by);
function holdName(n, by) { db.freed[n] = { until: now() + NAME_HOLD_DAYS * 86400000, by: by || '' }; }
function otherUser(n) { const r = userByName(needName(n)); if (!r) fail(404, 'Nutzer nicht gefunden'); return r; }
function unlinkContact(a, b) { delete a.contacts[b.name]; delete b.contacts[a.name]; }

const routes = [];
const route = (method, re, auth, fn, max) => routes.push({ method, re, auth, fn, max: max || BODY_MAX });   // max: größte Anfrage in Byte

route('GET', /^\/v1\/info$/, false, () => serverInfo());

route('POST', /^\/v1\/register$/, false, (req, b) => {
  const ip = clientIp(req), net24 = ip.includes(':') ? ip.split(':').slice(0, 3).join(':') : ip.split('.').slice(0, 3).join('.');
  if (limited('reg:' + ip, 20, 3600000) || limited('regn:' + net24, 40, 3600000) || limited('reg', 300, 3600000)) fail(429, 'Zu viele Registrierungen, bitte später');
  if (REGISTER_CODE && String(b.code || '') !== REGISTER_CODE) fail(403, 'Registrierungscode falsch');
  const name = needName(b.name);
  if (RESERVED.has(name)) fail(400, 'Dieser Name ist reserviert');
  if (nameTaken(name)) fail(409, 'Name schon vergeben');
  if (Object.keys(db.users).length >= MAX_USERS) fail(403, 'Server ist voll');
  const token = crypto.randomBytes(32).toString('hex');
  db.users[name] = newUser(name, token);
  if (b.test === true) db.users[name].test = true;      // Testkonten zählen nicht in der Statistik
  byToken.set(db.users[name].th, name);
  save();
  return { name, token };
});

route('GET', /^\/v1\/me$/, true, (req, b, u) => meView(u));

route('PUT', /^\/v1\/me$/, true, (req, b, u) => {
  if (b.cfg && typeof b.cfg === 'object') {
    const c = b.cfg;
    if (Array.isArray(c.qr)) u.cfg.qr = c.qr.map((x) => cleanText(x, 40)).filter(Boolean).slice(0, 10);
    if (typeof c.vibe === 'boolean') u.cfg.vibe = c.vibe;
    if (typeof c.notify === 'boolean') u.cfg.notify = c.notify;
    if (typeof c.beep === 'boolean') u.cfg.beep = c.beep;
    const mins = (v, lo, hi) => Math.min(hi, Math.max(lo, Math.round(v)));
    if (Number.isFinite(c.pushGap)) u.cfg.pushGap = mins(c.pushGap, 0, 240);        // 0 = jede Nachricht
    if (Number.isFinite(c.pauseMin)) u.cfg.pauseMin = mins(c.pauseMin, 1, 480);     // Dauer der Pause per Taste
    if (typeof c.push === 'string') {
      if (!['', 'ntfy', 'telegram', 'pushover'].includes(c.push)) fail(400, 'Unbekannter Benachrichtigungsdienst');
      u.cfg.push = c.push;
    }
    if (typeof c.poUser === 'string') {         // Pushover: Nutzerschlüssel + (falls der Server keinen hat) Anwendungstoken
      if (c.poUser && !/^[A-Za-z0-9]{30}$/.test(c.poUser)) fail(400, 'Ungültiger Pushover-Nutzerschlüssel (30 Zeichen)');
      u.cfg.poUser = c.poUser;
    }
    if (typeof c.poToken === 'string') {
      if (c.poToken && !/^[A-Za-z0-9]{30}$/.test(c.poToken)) fail(400, 'Ungültiges Pushover-Anwendungstoken (30 Zeichen)');
      u.cfg.poToken = c.poToken;
    }
    if (c.push === 'pushover' && (!u.cfg.poUser || (!u.cfg.poToken && !PUSHOVER_TOKEN))) fail(400, 'Pushover: Schlüssel fehlt');
    if (c.push === 'telegram' && !u.cfg.tgChat) fail(400, 'Telegram: erst verbinden');
    /* ntfy: eigener Server (nur https, kein localhost/IP → kein Zugriff aufs interne Netz) und Thema.
       Das Thema wirkt wie ein Passwort: auf dem öffentlichen Server mind. 12 Zeichen (zufällig erzeugt),
       auf dem eigenen Server darf es kürzer sein (dort regeln Zugangsdaten/ACL, wer mitliest). Leer = aus. */
    if (typeof c.ntfyUrl === 'string' || typeof c.ntfy === 'string') {
      let url = typeof c.ntfyUrl === 'string' ? c.ntfyUrl.trim().replace(/\/+$/, '') : (u.cfg.ntfyUrl || '');
      if (url && typeof c.ntfyUrl === 'string') {
        let h; try { const x = new URL(url); h = x.protocol === 'https:' && !x.search && !x.hash && x.hostname; } catch (e) { h = ''; }
        if (!h || url.length > 200 || net.isIP(h.replace(/^\[|\]$/g, '')) || /^localhost$|\.local$|\.internal$/i.test(h) || !h.includes('.'))
          fail(400, 'Ungültiger ntfy-Server (https://…)');
        if (url === NTFY_URL) url = '';
      }
      const topic = typeof c.ntfy === 'string' ? c.ntfy : (u.cfg.ntfy || '');
      if (topic && !(url ? /^[A-Za-z0-9_-]{1,64}$/ : /^[A-Za-z0-9_-]{12,64}$/).test(topic))
        fail(400, url ? 'Ungültiges ntfy-Thema (bis 64 Zeichen A–Z, 0–9, _ -)' : 'Ungültiges ntfy-Thema (12–64 Zeichen A–Z, 0–9, _ -)');
      u.cfg.ntfyUrl = url;
      u.cfg.ntfy = topic;
    }
    if (c.push === 'ntfy' && !u.cfg.ntfy) fail(400, 'ntfy: Thema fehlt');
    /* Zugang zum eigenen ntfy-Server (optional): Benutzername + Passwort oder nur ein Zugangstoken; leer = ohne Anmeldung */
    if (typeof c.ntfyUser === 'string' || typeof c.ntfyPass === 'string') {
      const nu = typeof c.ntfyUser === 'string' ? c.ntfyUser.trim() : (u.cfg.ntfyUser || '');
      const np = typeof c.ntfyPass === 'string' ? c.ntfyPass : (u.cfg.ntfyPass || '');
      if (nu.length > 64 || /[:\x00-\x1f\x7f]/.test(nu)) fail(400, 'Ungültiger ntfy-Benutzername');
      if (np.length > 128 || /[\x00-\x1f\x7f]/.test(np) || (!nu && /[^\x21-\x7e]/.test(np)))   // ein Token geht roh in den Header
        fail(400, 'Ungültiges ntfy-Passwort oder -Token');
      if (nu && !np) fail(400, 'ntfy: Passwort fehlt');
      u.cfg.ntfyUser = nu;
      u.cfg.ntfyPass = np;
    }
  }
  if (typeof b.timelineToken === 'string') {
    const tl = cleanText(b.timelineToken, 128).replace(/[^A-Za-z0-9_-]/g, '');
    if (tl !== u.tl) console.log('Timeline-Token', tl ? 'gesetzt' : 'entfernt', 'für', u.name);
    u.tl = tl;
  }
  if (b.dev && typeof b.dev === 'object') u.dev = { spk: b.dev.spk === true, rec: b.dev.rec === true };   // Uhr kann abspielen/aufnehmen
  if (typeof b.pubKey === 'string') {
    if (!B64.test(b.pubKey) || b.pubKey.length !== 44) fail(400, 'Ungültiger öffentlicher Schlüssel');
    if (b.pubKey !== u.pk) { u.pk = b.pubKey; u.pkTs = now(); }
  }
  save();
  return meView(u);
});

/* Handy-Benachrichtigungen pausieren (Taste auf der Uhr): {on:true[, min]} für cfg.pauseMin Minuten, {on:false} beendet */
route('POST', /^\/v1\/me\/pause$/, true, (req, b, u) => {
  const min = Number.isFinite(b.min) ? Math.min(480, Math.max(1, Math.round(b.min))) : (u.cfg.pauseMin || 15);
  u.pushOff = b.on === false ? 0 : now() + min * 60000;
  save();
  return meView(u);
});

/* Telegram verbinden: eigener Bot (Token von @BotFather), Chat-ID holt der Server über getUpdates.
   {bot: ''} trennt die Verbindung. */
route('POST', /^\/v1\/me\/telegram$/, true, async (req, b, u) => {
  if (limited('tg:' + u.name, 10, 600000)) fail(429, 'Zu viele Versuche, bitte später');
  const bot = typeof b.bot === 'string' ? b.bot.trim() : '';
  if (!bot) { u.cfg.tgBot = ''; u.cfg.tgChat = ''; if (u.cfg.push === 'telegram') u.cfg.push = ''; save(); return meView(u); }
  if (!/^\d{5,15}:[A-Za-z0-9_-]{30,50}$/.test(bot)) fail(400, 'Ungültiges Bot-Token');
  const r = await telegramChat(bot);
  if (r.error === 'bot') fail(400, 'Telegram kennt dieses Bot-Token nicht');
  if (r.error === 'nochat') fail(400, 'Schreib deinem Bot zuerst /start in Telegram');
  if (r.error) fail(502, 'Telegram nicht erreichbar');
  u.cfg.tgBot = bot; u.cfg.tgChat = r.chat; u.cfg.push = 'telegram';
  save();
  return meView(u);
});

/* idle: nie benutzt → Name nicht sperren. Sonst bleibt der Name NAME_HOLD_DAYS gesperrt (niemand kann sich als frühere Person ausgeben),
   die Gruppennachrichten des Kontos verschwinden, und es steht in keiner Blockliste mehr. */
function deleteUser(u, idle) {
  if (!u.test && !idle) { holdName(u.name); for (const a of u.aliases || []) holdName(a); }
  for (const n in db.users) { const o = db.users[n]; if (o.blocked.includes(u.name)) o.blocked = o.blocked.filter((x) => x !== u.name); }
  for (const gid of u.groups) {
    const g = db.groups[gid], ch = g && db.chats['g:' + gid];
    if (!ch || !ch.msgs.some((m) => m.f === u.name)) continue;
    ch.msgs = ch.msgs.filter((m) => m.f !== u.name);
    ch.del = ++db.seq;
    for (const n of g.members) if (n !== u.name) wake(n);
  }
  for (const n in u.contacts) if (db.users[n]) delete db.users[n].contacts[u.name];
  for (const gid of u.groups.concat(u.ginv)) leaveGroup(u, db.groups[gid]);
  for (const k in db.chats) if (k.startsWith('d:') && k.slice(2).split('|').includes(u.name)) delete db.chats[k];
  delete db.chats[sysKey(u.name)];
  byToken.delete(u.th);
  for (const a of u.aliases || []) byAlias.delete(a);
  delete db.users[u.name];
  save();
}
route('DELETE', /^\/v1\/me$/, true, (req, b, u) => { deleteUser(u); return { ok: true }; });
/* Betreiber: Konten löschen ohne deren Token – Namen (je Zeile) in data/delete-users.txt, Neustart; Datei wird danach umbenannt */
try {
  const f = path.join(path.dirname(DB_FILE), 'delete-users.txt');
  const names = fs.readFileSync(f, 'utf8').split(/\s+/).map((x) => x.trim().toLowerCase()).filter(Boolean);
  for (const n of names) { const u = db.users[n]; console.log('Betreiber-Löschung', n, u ? 'gelöscht' : 'nicht gefunden'); if (u) deleteUser(u); }
  fs.renameSync(f, f + '.done');
} catch (e) { if (e.code !== 'ENOENT') console.error('delete-users.txt', e.message); }

/* Zweitnamen: unter weiteren Namen erreichbar sein (z. B. Entwickler- und Privatname); Kontakte sehen danach den Hauptnamen */
route('POST', /^\/v1\/me\/aliases$/, true, (req, b, u) => {
  const name = needName(b.name);
  if (RESERVED.has(name)) fail(400, 'Dieser Name ist reserviert');
  if (name === u.name || (u.aliases || []).includes(name)) return meView(u);
  if (nameTaken(name, u.name)) fail(409, 'Name schon vergeben');
  if ((u.aliases || []).length >= ALIASES_MAX) fail(400, 'Zu viele Zweitnamen');
  if (limited('alias:' + u.name, 10, 3600000)) fail(429, 'Zu viele Versuche, bitte später');
  u.aliases = (u.aliases || []).concat(name);
  byAlias.set(name, u.name);
  save();
  return meView(u);
});
route('DELETE', /^\/v1\/me\/aliases\/([a-z0-9_]{3,16})$/, true, (req, b, u, m) => {
  if (!(u.aliases || []).includes(m[1])) fail(404, 'Nicht gefunden');
  u.aliases = u.aliases.filter((x) => x !== m[1]);
  byAlias.delete(m[1]);
  if (!u.test) holdName(m[1], u.name);   // Einladungen an den alten Zweitnamen landen nicht bei jemand Neuem
  save();
  return meView(u);
});

/* Kontakte: Einladung schicken; hat der andere mich schon eingeladen, ist es damit angenommen */
route('POST', /^\/v1\/contacts$/, true, (req, b, u) => {
  const r = otherUser(b.name);
  if (r === u) fail(400, 'Das bist du selbst');
  if (u.blocked.includes(r.name)) fail(400, 'Du hast diesen Nutzer blockiert');
  if (Object.keys(u.contacts).length >= CONTACTS_MAX) fail(400, 'Zu viele Kontakte');
  if (limited('inv:' + u.name, 30, 3600000)) fail(429, 'Zu viele Einladungen, bitte später');
  const st = u.contacts[r.name];
  if (st === 'ok' || st === 'out') return meView(u);
  if (st === 'in') { u.contacts[r.name] = 'ok'; r.contacts[u.name] = 'ok'; pushPhone(r, u.name + ' accepted your contact request'); }
  else if (!r.blocked.includes(u.name)) { u.contacts[r.name] = 'out'; r.contacts[u.name] = 'in'; wake(r.name); pushPhone(r, 'Contact request from ' + u.name); }
  else u.contacts[r.name] = 'out';             // Blockiert: sieht für den Absender aus wie eine offene Einladung
  save();
  return meView(u);
});
route('POST', /^\/v1\/contacts\/([a-z0-9_]{3,16})\/accept$/, true, (req, b, u, m) => {
  const r = otherUser(m[1]);
  if (u.contacts[r.name] !== 'in') fail(404, 'Keine Einladung von ' + r.name);
  u.contacts[r.name] = 'ok'; r.contacts[u.name] = 'ok';
  save();
  pushPhone(r, u.name + ' accepted your contact request');
  return meView(u);
});
route('DELETE', /^\/v1\/contacts\/([a-z0-9_]{3,16})$/, true, (req, b, u, m) => {   // entfernen, ablehnen, zurückziehen
  const r = db.users[m[1]];
  if (r) unlinkContact(u, r); else delete u.contacts[m[1]];
  save();
  return meView(u);
});
route('POST', /^\/v1\/blocks$/, true, (req, b, u) => {
  const r = otherUser(b.name);
  if (r === u) fail(400, 'Das bist du selbst');
  unlinkContact(u, r);
  if (!u.blocked.includes(r.name)) u.blocked.push(r.name);
  if (u.blocked.length > 500) u.blocked.shift();
  save();
  return meView(u);
});
route('DELETE', /^\/v1\/blocks\/([a-z0-9_]{3,16})$/, true, (req, b, u, m) => {
  u.blocked = u.blocked.filter((x) => x !== m[1]);
  save();
  return meView(u);
});

/* Gruppen: Ersteller lädt Kontakte ein, Eingeladene nehmen an; jeder kann austreten, der Besitzer kann Mitglieder entfernen */
function needGroup(id) { const g = db.groups[id]; if (!g) fail(404, 'Gruppe nicht gefunden'); return g; }
function leaveGroup(u, g) {
  if (!g) return;
  g.members = g.members.filter((x) => x !== u.name);
  g.invited = g.invited.filter((x) => x !== u.name);
  u.groups = u.groups.filter((x) => x !== g.id);
  u.ginv = u.ginv.filter((x) => x !== g.id);
  if (!g.members.length) {
    for (const n of g.invited) if (db.users[n]) db.users[n].ginv = db.users[n].ginv.filter((x) => x !== g.id);
    delete db.groups[g.id]; delete db.chats['g:' + g.id];
  } else if (g.owner === u.name) g.owner = g.members[0];
}
function inviteToGroup(u, g, name) {
  const r = otherUser(name);
  if (u.contacts[r.name] !== 'ok') fail(400, r.name + ' ist nicht in deinen Kontakten');
  if (g.members.includes(r.name) || g.invited.includes(r.name)) return;
  if (g.members.length + g.invited.length >= GROUP_MAX) fail(400, 'Gruppe ist voll');
  if (r.blocked.includes(u.name)) return;
  g.invited.push(r.name);
  if (!r.ginv.includes(g.id)) r.ginv.push(g.id);
  wake(r.name);
}
route('POST', /^\/v1\/groups$/, true, (req, b, u) => {
  const title = cleanText(b.title, 24);
  if (!title) fail(400, 'Gruppenname fehlt');
  if (u.groups.length >= GROUPS_PER_USER) fail(400, 'Zu viele Gruppen');
  const members = Array.isArray(b.members) ? b.members.slice(0, GROUP_MAX - 1).map(needName) : [];
  for (const n of members) if (u.contacts[n] !== 'ok') fail(400, n + ' ist nicht in deinen Kontakten');
  if (limited('grp:' + u.name, 20, 3600000)) fail(429, 'Zu viele neue Gruppen, bitte später');
  let id;
  do id = 'g' + crypto.randomBytes(5).toString('hex'); while (db.groups[id]);
  const g = db.groups[id] = { id, title, owner: u.name, members: [u.name], invited: [], created: now() };
  u.groups.push(id);
  for (const n of members) inviteToGroup(u, g, n);
  save();
  return meView(u);
});
route('POST', /^\/v1\/groups\/(g[a-f0-9]{10})\/invite$/, true, (req, b, u, m) => {
  const g = needGroup(m[1]);
  if (!g.members.includes(u.name)) fail(403, 'Kein Mitglied');
  inviteToGroup(u, g, b.name);
  save();
  return meView(u);
});
route('POST', /^\/v1\/groups\/(g[a-f0-9]{10})\/accept$/, true, (req, b, u, m) => {
  const g = needGroup(m[1]);
  if (!g.invited.includes(u.name)) fail(404, 'Keine Einladung');
  if (u.groups.length >= GROUPS_PER_USER) fail(400, 'Zu viele Gruppen');
  g.invited = g.invited.filter((x) => x !== u.name);
  g.members.push(u.name);
  u.ginv = u.ginv.filter((x) => x !== g.id);
  u.groups.push(g.id);
  save();
  return meView(u);
});
route('PUT', /^\/v1\/groups\/(g[a-f0-9]{10})$/, true, (req, b, u, m) => {
  const g = needGroup(m[1]);
  if (!g.members.includes(u.name)) fail(403, 'Kein Mitglied');
  const title = cleanText(b.title, 24);
  if (title) g.title = title;
  save();
  return meView(u);
});
route('DELETE', /^\/v1\/groups\/(g[a-f0-9]{10})\/members\/([a-z0-9_]{3,16})$/, true, (req, b, u, m) => {   // Mitglied entfernen / Einladung zurückziehen
  const g = needGroup(m[1]);
  if (g.owner !== u.name) fail(403, 'Nur der Besitzer der Gruppe darf das');
  const r = db.users[m[2]];
  if (!r || r.name === u.name || (!g.members.includes(r.name) && !g.invited.includes(r.name))) fail(404, 'Nutzer nicht gefunden');
  leaveGroup(r, g);
  wake(r.name);
  save();
  return meView(u);
});
route('DELETE', /^\/v1\/groups\/(g[a-f0-9]{10})$/, true, (req, b, u, m) => {   // austreten bzw. Einladung ablehnen
  leaveGroup(u, db.groups[m[1]]);
  save();
  return meView(u);
});

/* Öffentliche Schlüssel aller Kontakte und Gruppenmitglieder (nur an diese, kein Verzeichnis für Fremde) */
route('GET', /^\/v1\/keys$/, true, (req, b, u) => {
  const names = new Set([u.name]);
  for (const n in u.contacts) if (u.contacts[n] === 'ok') names.add(n);
  for (const gid of u.groups) if (db.groups[gid]) db.groups[gid].members.forEach((n) => names.add(n));
  const keys = {};
  for (const n of names) if (db.users[n] && db.users[n].pk) keys[n] = db.users[n].pk;
  /* Uhr mit Lautsprecher und Mikrofon: kann Sprachnachrichten abspielen und beantworten */
  const voice = [...names].filter((n) => db.users[n] && db.users[n].dev && db.users[n].dev.spk && db.users[n].dev.rec);
  return { keys, voice };
});

/* Chats und Nachrichten */
route('GET', /^\/v1\/chats$/, true, (req, b, u) => ({ seq: db.seq, chats: chatList(u), invites: meView(u).invitesIn.length + u.ginv.length }));
route('GET', /^\/v1\/chats\/([ug]\.[a-z0-9_]{3,16})\/messages$/, true, (req, b, u, m, q) => {
  const a = chatAccess(u, m[1]);
  if (!a) fail(404, 'Chat nicht gefunden');
  const limit = Math.max(1, Math.min(HISTORY_MAX, Number(q.get('limit')) || HISTORY_MAX));
  const msgs = ((db.chats[a.key] || {}).msgs || []).filter((x) => visible(u, x)).slice(-limit).map((x) => msgView(x, u.name));
  return { chat: a.cid, title: chatTitle(u, a.cid), read: u.read[a.key] || 0, msgs };
});
route('POST', /^\/v1\/chats\/([ug]\.[a-z0-9_]{3,16})\/messages$/, true, (req, b, u, m) => {
  const a = chatAccess(u, m[1]);
  if (!a) fail(404, 'Chat nicht gefunden');
  if (a.sys) fail(403, 'Dieser Chat ist schreibgeschützt');
  const e = cleanEnc(b.e, [u.name].concat(a.to));
  if (limited('msg:' + u.name, 30, 60000) || limited('msgh:' + u.name, 600, 3600000)) fail(429, 'Zu viele Nachrichten, bitte kurz warten');
  return { msg: msgView(postMessage(u, a, e, b.voice === true), u.name) };
});
/* Sprachnachricht: e = verschlüsselter Hinweistext (alte Apps zeigen ihn), audio = verschlüsselte Audiodaten (Base64) */
route('POST', /^\/v1\/chats\/([ug]\.[a-z0-9_]{3,16})\/audio$/, true, (req, b, u, m) => {
  if (!AUDIO_SEC) fail(403, 'Sprachnachrichten sind auf diesem Server aus');
  const a = chatAccess(u, m[1]);
  if (!a) fail(404, 'Chat nicht gefunden');
  if (a.sys) fail(403, 'Dieser Chat ist schreibgeschützt');
  // nur wenn alle (auch der Absender) Lautsprecher und Mikrofon haben – sonst bleibt es beim Diktat
  const canVoice = (n) => db.users[n] && db.users[n].dev && db.users[n].dev.spk && db.users[n].dev.rec;
  if (![u.name].concat(a.to).every(canVoice)) fail(403, 'Sprachnachrichten gehen nur, wenn alle eine Uhr mit Lautsprecher und Mikrofon haben');
  const e = cleanEnc(b.e, [u.name].concat(a.to));
  if (typeof b.audio !== 'string' || b.audio.length < 80 || b.audio.length > AUDIO_B64_MAX || !B64.test(b.audio)) fail(400, 'Ungültige Sprachnachricht');
  if (limited('aud:' + u.name, 20, 600000) || limited('msg:' + u.name, 30, 60000) || limited('msgh:' + u.name, 600, 3600000)) fail(429, 'Zu viele Nachrichten, bitte kurz warten');
  const day = new Date().toISOString().slice(0, 10);
  if (!u.audDay || u.audDay.d !== day) u.audDay = { d: day, b: 0 };
  if (u.audDay.b + b.audio.length > AUDIO_USER_DAY) fail(429, 'Tageslimit für Sprachnachrichten erreicht');
  if (audioBytes + b.audio.length > AUDIO_TOTAL) { console.error('Audio-Speicher voll', audioBytes); fail(507, 'Speicher für Sprachnachrichten ist voll'); }
  u.audDay.b += b.audio.length;
  return { msg: msgView(postMessage(u, a, e, false, b.audio), u.name) };
}, AUDIO_B64_MAX + 8192);
route('GET', /^\/v1\/chats\/([ug]\.[a-z0-9_]{3,16})\/audio\/(\d{1,12})$/, true, (req, b, u, m) => {
  const a = chatAccess(u, m[1]);
  const msg = a && db.chats[a.key] && db.chats[a.key].msgs.find((x) => x.id === Number(m[2]));
  if (!msg || !msg.a || !visible(u, msg)) fail(404, 'Sprachnachricht nicht gefunden');
  let audio;
  try { audio = fs.readFileSync(path.join(AUDIO_DIR, msg.id + '.b64'), 'utf8'); } catch (e) { fail(404, 'Sprachnachricht nicht gefunden'); }
  return { id: msg.id, audio };
});
/* Eigene Nachricht löschen: verschwindet für alle; die Chat-Nummer "del" meldet es beim Polling */
route('DELETE', /^\/v1\/chats\/([ug]\.[a-z0-9_]{3,16})\/messages\/(\d{1,12})$/, true, (req, b, u, m) => {
  const a = chatAccess(u, m[1]);
  const ch = a && db.chats[a.key];
  const i = ch ? ch.msgs.findIndex((x) => x.id === Number(m[2])) : -1;
  if (i < 0) fail(404, 'Nachricht nicht gefunden');
  if (ch.msgs[i].f !== u.name) fail(403, 'Nur eigene Nachrichten können gelöscht werden');
  ch.msgs.splice(i, 1);
  ch.del = ++db.seq;
  save();
  for (const n of a.to) wake(n);
  return { ok: true };
});
route('POST', /^\/v1\/chats\/([ug]\.[a-z0-9_]{3,16})\/read$/, true, (req, b, u, m) => {
  const a = chatAccess(u, m[1]);
  if (!a) fail(404, 'Chat nicht gefunden');
  const upTo = Math.min(db.seq, Number(b.upTo) || db.seq);
  if (upTo > (u.read[a.key] || 0)) { u.read[a.key] = upTo; save(); }
  return { ok: true };
});
/* Ergebnis der Handy-Benachrichtigung für den Test-Knopf: Antwort des Dienstes oder warum nichts rausging */
async function pushResult(u, p) {
  const c = u.cfg, service = c.push !== undefined ? c.push : (c.ntfy ? 'ntfy' : '');
  if (p) return Object.assign({ service }, await p);
  if (c.notify === false) return { service, ok: false, error: 'notifyOff' };
  if ((u.pushOff || 0) > now()) return { service, ok: false, error: 'paused', min: Math.ceil((u.pushOff - now()) / 60000) };
  return { service, ok: false, error: 'none' };
}
route('POST', /^\/v1\/test$/, true, async (req, b, u) => {
  if (limited('test:' + u.name, 5, 600000)) fail(429, 'Zu viele Anfragen');
  const delay = Math.max(0, Math.min(60, Math.round(Number(b.delay) || 0)));
  const name = u.name;
  const text = 'Test message received - WatchieTalkie2 works!' + (delay ? ' (sent with ' + delay + ' s delay)' : '');
  if (!delay) { const s = systemMessage(u, text); return { ok: true, delay, msg: msgView(s.msg, name), push: await pushResult(u, s.push) }; }
  setTimeout(() => { if (db.users[name]) systemMessage(db.users[name], text); }, delay * 1000);
  return { ok: true, delay };
});
/* Melden (Nutzer, Nachricht oder Rückmeldung): geht als ntfy-Push an den Betreiber und steht auf /admin.
   Wer eine Nachricht meldet, kann ihren entschlüsselten Text mitschicken – nur so kann der Betreiber sie überhaupt prüfen. */
function reportUrl() {
  let t = process.env.REPORT_NTFY || '';
  if (!t) try { t = fs.readFileSync(path.join(DATA, 'report-ntfy'), 'utf8').trim(); } catch (e) { return ''; }
  if (/^https:\/\//.test(t)) return t;
  return /^[A-Za-z0-9_-]{12,64}$/.test(t) && NTFY_URL !== 'off' ? NTFY_URL + '/' + t : '';
}
route('POST', /^\/v1\/report$/, true, (req, b, u) => {
  if (limited('rep:' + u.name, 10, 3600000)) fail(429, 'Zu viele Anfragen');
  const kind = ['user', 'message', 'feedback'].includes(b.kind) ? b.kind : 'feedback';
  const about = b.about ? needName(b.about) : '';
  const chat = typeof b.chat === 'string' && /^[ug]\.[a-z0-9_]{3,16}$/.test(b.chat) ? b.chat : '';
  const reason = cleanText(b.reason, 200), text = cleanText(b.text, 600);
  if (!reason && !text) fail(400, 'Bitte einen Grund angeben');
  const r = { ts: now(), from: u.name, kind, about, chat, msg: Number.isInteger(b.msg) ? b.msg : 0, reason, text };
  db.reports.push(r);
  if (db.reports.length > 200) db.reports.shift();
  save();
  console.log('Meldung', kind, 'von', u.name, about ? 'über ' + about : '');
  const url = reportUrl();
  if (url) httpsPost('Meldung', { name: '_operator' }, url, (kind === 'feedback' ? 'Feedback' : 'Report') + ' from ' + u.name + (about ? ' about ' + about : '') +
    (chat ? ' (' + chat + ')' : '') + (reason ? ': ' + reason : '') + (text ? '\n"' + text + '"' : ''),
    { 'Content-Type': 'text/plain; charset=utf-8', Title: 'WatchieTalkie2 ' + (kind === 'feedback' ? 'feedback' : 'report'), Tags: kind === 'feedback' ? 'speech_balloon' : 'warning', Priority: kind === 'feedback' ? '3' : '4' });
  return { ok: true };
});
/* Alles Neue seit "since" (Nachrichten-Nummer) – ein Aufruf reicht fürs Polling */
/* Öffentliche Statistik für die Info-Seite (nur Zähler, nichts Persönliches) */
route('GET', /^\/v1\/stats$/, false, () => ({ users: Object.values(db.users).filter((x) => !x.test).length, groups: Object.keys(db.groups).length,
  messages: db.stats.messages, voice: db.stats.voice, audio: db.stats.audio, since: db.stats.since, days: lastDays(14), version: VERSION, name: SERVER_NAME }));

/* ------------------------------------------------------------------ Admin -- */
/* Betreiber-Seite /admin. Schlüssel: ADMIN_KEY (Umgebung) oder SHA-256 des Schlüssels in data/admin-key.
   Ohne Schlüssel gibt es keine Admin-Routen (404). Zeigt nur Metadaten – nie Token, Schlüssel oder Push-Zugänge. */
function adminHash() {
  if (process.env.ADMIN_KEY) return sha(process.env.ADMIN_KEY);
  try { const h = fs.readFileSync(path.join(DATA, 'admin-key'), 'utf8').trim().toLowerCase(); return /^[0-9a-f]{64}$/.test(h) ? h : ''; } catch (e) { return ''; }
}
function needAdmin(req) {
  const h = adminHash();
  if (!h) fail(404, 'Nicht gefunden');
  const ip = clientIp(req);
  if (limited('admfail:' + ip, 10, 600000, true)) fail(429, 'Zu viele Anfragen');
  const m = /^Admin (.+)$/.exec(String(req.headers.authorization || ''));
  const got = Buffer.from(sha(m ? m[1] : ''), 'hex'), want = Buffer.from(h, 'hex');
  if (!crypto.timingSafeEqual(got, want)) { limited('admfail:' + ip, 10, 600000); fail(401, 'Admin-Schlüssel falsch'); }
}
function adminUser(u) {
  const c = { ok: 0, in: 0, out: 0 };
  for (const n in u.contacts) c[u.contacts[n]]++;
  const c2 = u.cfg || {};
  return { name: u.name, aliases: (u.aliases || []).slice(), created: u.created, seen: u.seen, pubKey: !!u.pk, test: !!u.test,
    contacts: c.ok, invitesIn: c.in, invitesOut: c.out, groups: u.groups.length, blocked: u.blocked.length,
    push: c2.push !== undefined ? c2.push : (c2.ntfy ? 'ntfy' : ''), timeline: !!u.tl };
}
route('GET', /^\/v1\/admin\/users$/, false, (req) => {
  needAdmin(req);
  const us = Object.values(db.users);
  return { version: VERSION, users: us.map(adminUser).sort((a, b) => b.created - a.created),
    stats: { users: us.filter((x) => !x.test).length, test: us.filter((x) => x.test).length, groups: Object.keys(db.groups).length,
      chats: Object.keys(db.chats).length, messages: db.stats.messages, voice: db.stats.voice, audio: db.stats.audio, since: db.stats.since },
    reports: db.reports.slice(-50).reverse(), reportPush: !!reportUrl() };
});
route('DELETE', /^\/v1\/admin\/users\/([a-z0-9_]{3,16})$/, false, (req, b, u, m) => {
  needAdmin(req);
  const r = db.users[m[1]];
  if (!r) fail(404, 'Nicht gefunden');
  deleteUser(r);
  console.log('Admin-Löschung', m[1]);
  return { ok: true };
});

/* Konto zurücksetzen (Handy verloren, kein Übertragungscode): neuer Token, öffentlicher Schlüssel und Timeline-Token
   werden verworfen. Name, Kontakte, Gruppen bleiben. Den neuen geheimen Schlüssel erzeugt die Admin-Seite im Browser –
   der Server sieht ihn nie. In jedem Chat des Kontos erscheint ein Hinweis (Klartext wie Systemnachrichten). */
route('POST', /^\/v1\/admin\/users\/([a-z0-9_]{3,16})\/reset$/, false, (req, b, u, m) => {
  needAdmin(req);
  const r = db.users[m[1]];
  if (!r) fail(404, 'Nicht gefunden');
  const token = crypto.randomBytes(32).toString('hex');
  byToken.delete(r.th);
  r.th = sha(token); r.pk = ''; r.pkTs = now(); r.tl = '';
  byToken.set(r.th, r.name);
  const t = r.name + ' reset their account';
  const chats = [];
  for (const n in r.contacts) if (r.contacts[n] === 'ok') chats.push({ key: dmKey(r.name, n), to: [n] });
  for (const gid of r.groups) { const g = db.groups[gid]; if (g) chats.push({ key: 'g:' + g.id, to: g.members.filter((x) => x !== r.name) }); }
  for (const c of chats) {
    const ch = chatOf(c.key);
    ch.msgs.push({ id: ++db.seq, f: SYSTEM, t, ts: now() });
    if (ch.msgs.length > HISTORY_MAX) ch.msgs.splice(0, ch.msgs.length - HISTORY_MAX);
  }
  save();
  for (const c of chats) for (const n of c.to) wake(n);
  console.log('Admin-Reset', r.name, '(' + chats.length + ' Chats benachrichtigt)');
  return { name: r.name, token, chats: chats.length };
});

/* Long-Polling: Wartende Abfragen je Nutzer; neue Nachrichten/Einladungen wecken sie sofort */
const waiters = new Map();            // Name → Set von Weck-Funktionen
let waiterCount = 0;
function wake(name) {
  const set = waiters.get(name);
  if (!set) return;
  waiters.delete(name);
  for (const fn of set) fn();
}
function pollResult(u, since) {
  const out = [], del = [];
  if (since < db.seq) {
    for (const cid of chatList(u).map((c) => c.id)) {
      const a = chatAccess(u, cid);
      if (db.chats[a.key] && db.chats[a.key].del > since) del.push(cid);
      for (const msg of (db.chats[a.key] || { msgs: [] }).msgs) if (msg.id > since && msg.f !== u.name && visible(u, msg)) out.push(Object.assign({ chat: cid }, msgView(msg, u.name)));
    }
  }
  out.sort((x, y) => x.id - y.id);
  /* Höchstens 50 auf einmal, die ältesten zuerst; seq zeigt dann auf die letzte gelieferte – die App holt den Rest gleich nach */
  if (out.length > 50) return { seq: out[49].id, msgs: out.slice(0, 50), del, more: true, invites: meView(u).invitesIn.length + u.ginv.length };
  return { seq: db.seq, msgs: out, del, invites: meView(u).invitesIn.length + u.ginv.length };
}
route('GET', /^\/v1\/poll$/, true, (req, b, u, m, q) => {
  const since = Number(q.get('since')) || 0;
  const wait = Math.max(0, Math.min(POLL_WAIT_MAX, Number(q.get('wait')) || 0));
  const invites = Number(q.get('invites'));
  const first = pollResult(u, since);
  const changed = first.msgs.length || first.del.length || (q.has('invites') && invites !== first.invites);
  const set = waiters.get(u.name);
  if (!wait || changed || waiterCount >= 2000 || (set && set.size >= 3)) return first;
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return; done = true; waiterCount--; clearTimeout(timer);
      const s = waiters.get(u.name); if (s) { s.delete(finish); if (!s.size) waiters.delete(u.name); }
      resolve(db.users[u.name] ? pollResult(u, since) : { seq: db.seq, msgs: [], del: [], invites: 0 });
    };
    const timer = setTimeout(finish, wait * 1000);
    waiterCount++;
    if (!waiters.has(u.name)) waiters.set(u.name, new Set());
    waiters.get(u.name).add(finish);
    if (req.wtRes) req.wtRes.on('close', finish);
  });
});

/* --------------------------------------------------------------- HTTP -- */
const STATIC = { '/admin': 'admin.html', '/': 'index.html', '/index.html': 'index.html', '/impressum.html': 'impressum.html', '/favicon.svg': 'favicon.svg', '/icon.svg': 'icon.svg' };
const TYPES = { html: 'text/html; charset=utf-8', svg: 'image/svg+xml' };
/* Fehlermeldungen auf Englisch, wenn der Client nicht Deutsch spricht (Accept-Language) */
const EN_ERR = { 'Ungültiges ntfy-Thema (12–64 Zeichen A–Z, 0–9, _ -)': 'Invalid ntfy topic (12–64 characters A–Z, 0–9, _ -)',
  'Ungültiger ntfy-Server (https://…)': 'Invalid ntfy server (https://…)', 'Ungültiges ntfy-Thema (bis 64 Zeichen A–Z, 0–9, _ -)': 'Invalid ntfy topic (up to 64 characters A–Z, 0–9, _ -)', 'ntfy: Thema fehlt': 'ntfy: topic missing',
  'Ungültiger ntfy-Benutzername': 'Invalid ntfy username', 'Ungültiges ntfy-Passwort oder -Token': 'Invalid ntfy password or token',
  'ntfy: Passwort fehlt': 'ntfy: password missing',
  'Unbekannter Benachrichtigungsdienst': 'Unknown notification service', 'Telegram: erst verbinden': 'Telegram: connect first',
  'Ungültiger Pushover-Nutzerschlüssel (30 Zeichen)': 'Invalid Pushover user key (30 characters)',
  'Ungültiges Pushover-Anwendungstoken (30 Zeichen)': 'Invalid Pushover API token (30 characters)', 'Pushover: Schlüssel fehlt': 'Pushover: user key or API token missing',
  'Ungültiges Bot-Token': 'Invalid bot token', 'Telegram kennt dieses Bot-Token nicht': 'Telegram does not know this bot token',
  'Schreib deinem Bot zuerst /start in Telegram': 'Send /start to your bot in Telegram first', 'Telegram nicht erreichbar': 'Telegram not reachable',
  'Zu viele Versuche, bitte später': 'Too many attempts, please try later', 'Chat nicht gefunden': 'Chat not found', 'Dieser Chat ist schreibgeschützt': 'This chat is read-only', 'Das bist du selbst': 'That is you', 'Dieser Name ist reserviert': 'This name is reserved',
  'Du hast diesen Nutzer blockiert': 'You blocked this user', 'Gruppe ist voll': 'Group is full', 'Gruppe nicht gefunden': 'Group not found',
  'Gruppenname fehlt': 'Group name missing', 'Kein Mitglied': 'Not a member', 'Keine Einladung': 'No invitation',
  'Nachricht muss verschlüsselt sein – bitte App aktualisieren': 'Message must be encrypted – please update the app',
  'Nachricht ohne Empfänger-Schlüssel': 'Message without recipient key', 'Name schon vergeben': 'Name already taken',
  'Nicht angemeldet': 'Not logged in', 'Nutzer nicht gefunden': 'User not found', 'Registrierungscode falsch': 'Wrong registration code',
  'Server ist voll': 'Server is full', 'Ungültige verschlüsselte Nachricht': 'Invalid encrypted message',
  'Ungültiger Name (3–16 Zeichen: a–z, 0–9, _)': 'Invalid name (3–16 characters: a–z, 0–9, _)', 'Ungültiger öffentlicher Schlüssel': 'Invalid public key',
  'Ungültiges JSON': 'Invalid JSON', 'Zu viele Einladungen, bitte später': 'Too many invitations, please try later', 'Zu viele Gruppen': 'Too many groups',
  'Zu viele Kontakte': 'Too many contacts', 'Zu viele Zweitnamen': 'Too many aliases', 'Zu viele Nachrichten, bitte kurz warten': 'Too many messages, please wait a moment',
  'Zu viele Registrierungen, bitte später': 'Too many registrations, please try later', 'Zu viele neue Gruppen, bitte später': 'Too many new groups, please try later',
  'Ungültige Adresse': 'Invalid address', 'Nicht gefunden': 'Not found', 'Zu viele Anfragen': 'Too many requests', 'Nur der Besitzer der Gruppe darf das': 'Only the group owner can do that',
  'Sprachnachrichten sind auf diesem Server aus': 'Voice messages are turned off on this server', 'Ungültige Sprachnachricht': 'Invalid voice message',
  'Sprachnachrichten gehen nur, wenn alle eine Uhr mit Lautsprecher und Mikrofon haben': 'Voice messages only work when everyone has a watch with speaker and microphone',
  'Sprachnachricht nicht gefunden': 'Voice message not found', 'Bitte einen Grund angeben': 'Please give a reason',
  'Tageslimit für Sprachnachrichten erreicht': 'Daily limit for voice messages reached', 'Speicher für Sprachnachrichten ist voll': 'Storage for voice messages is full',
  'Nachricht nicht gefunden': 'Message not found', 'Nur eigene Nachrichten können gelöscht werden': 'You can only delete your own messages', 'Zu groß': 'Too large', 'Serverfehler': 'Server error', 'Admin-Schlüssel falsch': 'Wrong admin key' };
function english(msg) {
  if (EN_ERR[msg]) return EN_ERR[msg];
  let m = /^Keine Einladung von (.*)$/.exec(msg); if (m) return 'No invitation from ' + m[1];
  m = /^(.*) ist nicht in deinen Kontakten$/.exec(msg); if (m) return m[1] + ' is not in your contacts';
  return msg;
}
function send(res, status, obj) {
  if (obj && obj.error && res.lang === 'en') obj = Object.assign({}, obj, { error: english(obj.error) });
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
  res.end(body);
}
function handleReq(req, res) {
  const al = String(req.headers['accept-language'] || '');
  res.lang = !al || /^de/i.test(al) ? 'de' : 'en';
  let url;
  try { url = new URL(req.url, 'http://x'); } catch (e) { return send(res, 400, { error: 'Ungültige Adresse' }); }
  const p = url.pathname.replace(/^\/api(?=\/)/, '');
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Max-Age': '86400' });
    return res.end();
  }
  if (req.method === 'GET' && STATIC[p]) {
    const f = STATIC[p];
    return fs.readFile(path.join(ROOT, 'pages', f), (e, data) => {
      if (e) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'Content-Type': TYPES[f.split('.').pop()], 'Cache-Control': 'max-age=300', 'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'" });
      res.end(data);
    });
  }
  req.wtRes = res;
  const r = routes.find((x) => x.method === req.method && x.re.test(p));
  if (!r) return send(res, 404, { error: 'Nicht gefunden' });
  if (limited('ip:' + clientIp(req), 600, 60000)) return send(res, 429, { error: 'Zu viele Anfragen' });
  let size = 0; const chunks = [];
  req.on('data', (c) => { size += c.length; if (size > r.max) { send(res, 413, { error: 'Zu groß' }); req.destroy(); } else chunks.push(c); });
  req.on('error', () => { /* egal */ });
  req.on('end', () => {
    if (size > r.max) return;
    try {
      let body = {};
      if (size) { try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (e) { fail(400, 'Ungültiges JSON'); } }
      if (!body || typeof body !== 'object') body = {};
      let u = null;
      if (r.auth) {
        u = userByToken(req);
        if (!u) fail(401, 'Nicht angemeldet');
        if (now() - u.seen > 60000) { u.seen = now(); save(); }
      }
      const out = r.fn(req, body, u, r.re.exec(p), url.searchParams);
      if (out && typeof out.then === 'function') out.then((x) => { if (!res.writableEnded && !res.destroyed) send(res, 200, x); }).catch((e) => { if (res.writableEnded) return; if (e instanceof ApiError) return send(res, e.status, { error: e.message }); console.error('Fehler', p, e); send(res, 500, { error: 'Serverfehler' }); });
      else send(res, 200, out);
    } catch (e) {
      if (e instanceof ApiError) return send(res, e.status, { error: e.message });
      console.error('Fehler', req.method, p, e);
      send(res, 500, { error: 'Serverfehler' });
    }
  });
}

/* ------------------------------------------------ Nur eine Instanz führt -- */
/* Passenger startet unter Last manchmal weitere Prozesse. Jeder hätte seinen eigenen Stand im Speicher.
   Deshalb: Der erste Prozess öffnet tmp/leader.sock und bedient alles; weitere reichen nur dorthin durch. */
const LEADER_SOCK = process.env.PSST_LEADER_SOCK || path.join(ROOT, 'tmp', 'leader.sock');
let isLeader = false;
function tryLead(cb) {
  try { fs.mkdirSync(path.dirname(LEADER_SOCK), { recursive: true }); } catch (e) { /* egal */ }
  const s = http.createServer(handleReq);
  s.once('error', (e) => {
    if (e.code !== 'EADDRINUSE') { console.error('leader', e.message); isLeader = true; return cb(true); }
    const probe = net.connect(LEADER_SOCK);
    probe.once('connect', () => { probe.destroy(); cb(false); });
    probe.once('error', () => { try { fs.unlinkSync(LEADER_SOCK); } catch (x) { /* egal */ } tryLead(cb); });
  });
  s.listen(LEADER_SOCK, () => { isLeader = true; cb(true); });
}
function proxyReq(req, res) {
  const pr = http.request({ socketPath: LEADER_SOCK, path: req.url, method: req.method, headers: req.headers }, (r) => {
    res.writeHead(r.statusCode, r.headers); r.pipe(res);
  });
  pr.on('error', () => tryLead((ok) => { if (ok) { db = loadDb(); reindex(); handleReq(req, res); } else { try { res.writeHead(503); res.end(); } catch (e) { /* egal */ } } }));
  req.pipe(pr);
}
const server = http.createServer((req, res) => (isLeader ? handleReq(req, res) : proxyReq(req, res)));
server.headersTimeout = 20000;
server.requestTimeout = 30000;
server.keepAliveTimeout = 10000;
server.on('clientError', (e, sock) => { try { sock.destroy(); } catch (x) { /* egal */ } });
const PP = typeof PhusionPassenger !== 'undefined' ? PhusionPassenger : null;   // eslint-disable-line no-undef
if (PP) { try { PP.configure({ autoInstall: false }); } catch (e) { console.error('Passenger', e.message); } }
cleanup();
tryLead((ok) => {
  if (!ok) console.log('Weitere Instanz (pid ' + process.pid + ') – reicht an die führende weiter');
  server.listen(PP ? 'passenger' : PORT, () => console.log('WatchieTalkie2-Server ' + VERSION + ' läuft ' + (PP ? 'unter Passenger' : 'auf Port ' + PORT)));
});
