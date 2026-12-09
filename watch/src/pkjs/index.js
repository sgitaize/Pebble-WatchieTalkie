/*
 * WatchieTalkie2 – Handy-Teil (PebbleKit JS). Spricht mit dem Server und reicht alles an die Uhr weiter.
 * Server-Adresse, Geräte-Token und geheimer Schlüssel liegen im localStorage; eingerichtet wird über die Einstellungsseite.
 * Nachrichten werden hier ver- und entschlüsselt (e2e.js) – der Server sieht nur Chiffretext.
 */
var E2E = require('./e2e');
var AUDIO = require('./audio');
E2E.init({ get: function (k) { return localStorage.getItem(k); }, set: function (k, v) { localStorage.setItem(k, v); } });
var DEFAULT_SERVER = 'https://watchietalkie.aize-it.de';
var CONFIG_URL = 'https://sgitaize.github.io/Pebble-WatchieTalkie/config/';
var C = { LIST_ITEM: 2, MSG_ITEM: 5, NEW_MSG: 7, QR_ITEM: 8, STATUS: 9, SENT: 10, AUD_DATA: 13,
  REC_END: 31, PLAY: 32, AUD_MORE: 33, READY: 20, OPEN: 21, SEND: 22, CLOSE: 23, ACCEPT: 24, DECLINE: 25, SEND_VOICE: 26, TEST: 27, BEEP: 28, DELETE: 29, PAUSE: 30, PUSH: 11, LOOK: 12 };
var SYS_CID = 'u.watchietalkie';     // System-Chat des Servers (Testnachrichten); was man hineinschickt, kommt als Echo zurück
var ECHO_CID = '_echo', ECHO_MID = 0x7FFFFFF0;   // Sprachtest aus dem Listenmenü (main.c ECHO_*)
var K = { CHAT: 0, CONTACT_INVITE: 1, GROUP_INVITE: 2 };

var server = localStorage.getItem('wt.server') || DEFAULT_SERVER;
var token = localStorage.getItem('wt.token') || '';
var keys = {};               // Name → öffentlicher Schlüssel (vom Server, gegen gespeicherte Stände geprüft)
var voiceNames = [];         // Kontakte/Gruppenmitglieder, deren Uhr Lautsprecher und Mikrofon hat (Sprachnachrichten)
var TEXT_MAX = 300;
var me = null;               // Antwort von /v1/me
var seq = -1;                // höchste bekannte Nachrichten-Nummer
var lastInvites = 0;
var openChat = '';
var pollTimer = null;
var listOk = false;          // Chat-Liste steht (auch leer) auf der Uhr

function platform() {
  try { return Pebble.getActiveWatchInfo().platform; } catch (e) { return 'basalt'; }
}
/* Time 2 / Pebble 2 Duo / Round 2: aktuelle PebbleOS zeichnet Emojis selbst → unverändert senden (main.c: SYS_EMOJI) */
function sysEmoji() { return ['emery', 'flint', 'gabbro'].indexOf(platform()) >= 0; }
/* Sprachnachrichten: aufnehmen per Mikrofon-Stream ans Handy (aktuelle PebbleOS), abspielen über den Lautsprecher.
   Beides können nur Time 2 und Pebble 2 Duo; die App meldet es dem Server (/v1/me dev). Angeboten wird eine Sprachnachricht
   nur, wenn beide Seiten (in Gruppen: alle) Lautsprecher und Mikrofon haben. */
function canRecord() { return ['emery', 'flint'].indexOf(platform()) >= 0; }
function hasSpeaker() { return ['emery', 'flint'].indexOf(platform()) >= 0; }
function maxMsgs() { return platform() === 'aplite' ? 10 : 30; }

/* ---------------------------------------------------------- Uhr-Warteschlange -- */
var queue = [], sending = false;
function toWatch(dict) { queue.push(dict); pump(); }
function pump() {
  if (sending || !queue.length) return;
  sending = true;
  var d = queue[0], tries = 0;
  function attempt() {
    Pebble.sendAppMessage(d, function () { queue.shift(); sending = false; pump(); }, function () {
      if (++tries < 4) setTimeout(attempt, 400);
      else { queue.shift(); sending = false; pump(); }
    });
  }
  attempt();
}
/* Ältere Uhren: Schriften ohne Emojis → gängige in Text-Smileys umwandeln, übrige als (emoji) */
var EMO = { '\uD83D\uDC4D': '(y)', '\uD83D\uDC4E': '(n)', '\uD83D\uDE00': ':D', '\uD83D\uDE03': ':D', '\uD83D\uDE04': ':D', '\uD83D\uDE01': ':D', '\uD83D\uDE02': 'xD', '\uD83E\uDD23': 'xD', '\uD83D\uDE0A': ':)', '\uD83D\uDE42': ':)',
  '\uD83D\uDE09': ';)', '\uD83D\uDE0D': '<3', '\u2764': '<3', '\uD83D\uDE18': ':*', '\uD83D\uDE22': ":'(", '\uD83D\uDE2D': ":'(", '\uD83D\uDE2E': ':O', '\uD83D\uDE1B': ':P', '\uD83D\uDE1C': ';P', '\uD83D\uDE41': ':(',
  '\uD83D\uDE1E': ':(', '\uD83D\uDE21': '>:(', '\uD83E\uDD14': '(?)', '\uD83D\uDC4B': 'o/', '\uD83C\uDF89': '\\o/', '\uD83D\uDE4F': '(thanks)', '\uD83D\uDC4C': '(ok)' };
function plain(s) {
  s = String(s || '');
  for (var k in EMO) s = s.split(k).join(EMO[k]);
  return s.replace(/[\uFE0F\u200D]/g, '').replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, '(emoji)');
}
/* Nachricht nur aus 1–3 Emojis, die die Uhr als Bild hat (EMOJI[] in main.c)? → kanonische Emojis, sonst null.
   Verwandte Emojis werden auf das nächste Bild abgebildet. */
var EMO_IMG = ['\uD83D\uDC4D', '\uD83D\uDE0A', '\uD83D\uDE02', '\u2764', '\uD83D\uDE09', '\uD83D\uDE00', '\uD83D\uDE18', '\uD83D\uDE2E',
  '\uD83D\uDE22', '\uD83D\uDE1E', '\uD83D\uDE21', '\uD83E\uDD14', '\uD83D\uDC4B', '\uD83C\uDF89', '\uD83D\uDE4F', '\uD83D\uDC4C', '\uD83D\uDC4E'];
var EMO_ALIAS = { '\uD83D\uDE03': '\uD83D\uDE00', '\uD83D\uDE04': '\uD83D\uDE00', '\uD83D\uDE01': '\uD83D\uDE00', '\uD83E\uDD23': '\uD83D\uDE02',
  '\uD83D\uDE42': '\uD83D\uDE0A', '\uD83D\uDE2D': '\uD83D\uDE22', '\uD83D\uDE41': '\uD83D\uDE1E', '\uD83D\uDE20': '\uD83D\uDE21' };
function emojiOnly(s) {
  var t = String(s || '').replace(/[\uFE0F\u200D\s]|\uD83C[\uDFFB-\uDFFF]/g, ''), out = [];
  var parts = t.match(/[\uD800-\uDBFF][\uDC00-\uDFFF]|[\s\S]/g) || [];
  if (!parts.length || parts.length > 3) return null;
  for (var i = 0; i < parts.length; i++) {
    var e = EMO_ALIAS[parts[i]] || parts[i];
    if (EMO_IMG.indexOf(e) < 0) return null;
    out.push(e);
  }
  return out.join('');
}
/* Nachrichtentext für die Uhr: reine Emoji-Nachricht als echte Emojis (Uhr zeigt Bilder), sonst Text */
/* Server-Zeit (ms) → Sekunden für die Zeitzeile auf der Uhr; v = diktiert */
function msgTs(msg) { return Math.floor((msg && msg.ts || 0) / 1000); }
function msgText(s, bytes) { return (!sysEmoji() && emojiOnly(s)) || trunc(s, bytes); }
/* Text auf eine Byte-Länge (UTF-8) kürzen, ohne Zeichen zu zerschneiden (auch keine Emojis) */
function trunc(s, bytes) {
  s = sysEmoji() ? String(s || '') : plain(s);
  if (unescape(encodeURIComponent(s)).length <= bytes) return s;
  while (s.length && unescape(encodeURIComponent(s + '…')).length > bytes) s = s.slice(0, /[\uD800-\uDBFF][\uDC00-\uDFFF]$/.test(s) ? -2 : -1);
  return s + '…';
}
function status(text) { toWatch({ CMD: C.STATUS, TEXT: trunc(text, 150) }); }

/* ---------------------------------------------------------------- Server -- */
function api(method, path, body, cb) {
  var x = new XMLHttpRequest();
  x.open(method, server.replace(/\/$/, '') + path, true);
  x.setRequestHeader('Content-Type', 'application/json');
  x.setRequestHeader('Accept-Language', 'en');
  if (token) x.setRequestHeader('Authorization', 'Bearer ' + token);
  var ms = path.indexOf('wait=') >= 0 ? 40000 : 15000, done = false;
  x.timeout = ms;
  /* eigene Zeitgrenze zusätzlich zu x.timeout – nicht jede Handy-App löst ontimeout zuverlässig aus */
  var guard = setTimeout(function () { finish({ status: 0, message: 'Server not responding' }); try { x.abort(); } catch (e) { /* egal */ } }, ms + 2000);
  function finish(err, j) { if (done) return; done = true; clearTimeout(guard); cb(err, j); }
  x.onload = function () {
    var j = null;
    try { j = JSON.parse(x.responseText); } catch (e) { /* leer */ }
    if (x.status >= 200 && x.status < 300) finish(null, j || {});
    else finish({ status: x.status, message: (j && j.error) || ('Error ' + x.status) });
  };
  x.onerror = x.ontimeout = function () { finish({ status: 0, message: 'Server unreachable' }); };
  x.send(body ? JSON.stringify(body) : null);
}
/* Vorübergehende Fehler (offline, Server down/überlastet) → automatisch erneut versuchen */
function transient(err) { return !err.status || err.status === 408 || err.status === 429 || err.status >= 500; }
function errText(err) {
  if (!err.status) return err.message;
  return transient(err) ? 'Server busy or down (' + err.status + ')' : err.message;
}
var retries = {};            // Schlüssel → { t: Timer, d: letzte Wartezeit in s }; 5 → 10 → 20 → 40 → 60 s
function retryLater(key, fn) {
  var r = retries[key] || (retries[key] = { t: null, d: 0 });
  if (r.t) return r.d;       // schon geplant (z. B. zwei parallele Anfragen gescheitert)
  r.d = Math.min(r.d ? r.d * 2 : 5, 60);
  r.t = setTimeout(function () { r.t = null; fn(); }, r.d * 1000);
  return r.d;
}
function retryDone(key) { var r = retries[key]; if (r) { clearTimeout(r.t); r.t = null; r.d = 0; } }

function sendQuickReplies() {
  var qr = (me && me.cfg && me.cfg.qr) || [];
  var vibe = (!me || !me.cfg || me.cfg.vibe !== false ? 1 : 0) | (!me || !me.cfg || me.cfg.beep !== false ? 2 : 0);
  if (!qr.length) toWatch({ CMD: C.QR_ITEM, IDX: 0, COUNT: 0, FLAGS: vibe });
  for (var i = 0; i < qr.length && i < 10; i++) toWatch({ CMD: C.QR_ITEM, IDX: i, COUNT: qr.length, TEXT: trunc(qr[i], 60), FLAGS: vibe });
  sendPush();
}
/* Stand der Handy-Benachrichtigung an die Uhr: eingerichtet?, Restminuten der Pause, Pausendauer */
function sendPush() {
  var c = (me && me.cfg) || {};
  var push = c.push !== undefined ? c.push : (c.ntfy ? 'ntfy' : '');
  toWatch({ CMD: C.PUSH, FLAGS: push && c.notify !== false ? 1 : 0, IDX: (me && me.pauseLeft) || 0, COUNT: c.pauseMin || 15 });
}
/* Aussehen auf der Uhr (nur auf diesem Handy gespeichert): Schriftgröße 0–2, Farben '#RRGGBB', Licht an,
   idle = Minuten ohne Bedienung bis die App sich beendet (0 = nie) */
var IDLE_MIN = [0, 1, 2, 5, 10, 15, 30];
function getLook() {
  var l = {}; try { l = JSON.parse(localStorage.getItem('wt.look') || '{}') || {}; } catch (e) { l = {}; }
  var hex = /^#[0-9a-f]{6}$/i;
  return { font: [0, 1, 2].indexOf(l.font) >= 0 ? l.font : 0, bg: hex.test(l.bg) ? l.bg : '#FFFFFF',
    fg: hex.test(l.fg) ? l.fg : '#000000', light: l.light === true, idle: IDLE_MIN.indexOf(l.idle) >= 0 ? l.idle : 5 };
}
function gcolor(hex) {   // '#RRGGBB' → GColor8 (2 Bit je Kanal)
  var n = parseInt(hex.slice(1), 16);
  return 0xC0 | ((n >> 22) & 3) << 4 | ((n >> 14) & 3) << 2 | ((n >> 6) & 3);
}
function sendLook() {
  var l = getLook();
  toWatch({ CMD: C.LOOK, IDX: l.font, COUNT: gcolor(l.bg) << 8 | gcolor(l.fg), FLAGS: (l.light ? 1 : 0) | l.idle << 8 });
}
/* Handy-Benachrichtigungen pausieren/fortsetzen (Menü auf der Uhr) */
function setPause(on) {
  if (!token) return;
  api('POST', '/v1/me/pause', { on: on }, function (err, r) {
    if (err) return status(errText(err));
    me = r;
    sendPush();
  });
}

/* Schlüssel der Kontakte holen; geänderte Schlüssel melden (möglicher Angriff oder neues Handy des Kontakts) */
function loadKeys(cb) {
  api('GET', '/v1/keys', null, function (err, r) {
    if (err) return cb(err);
    var pins = {}, changed = [];
    try { pins = JSON.parse(localStorage.getItem('wt.pins') || '{}'); } catch (e) { pins = {}; }
    keys = r.keys || {};
    voiceNames = r.voice || [];
    for (var n in keys) {
      if (pins[n] && pins[n] !== keys[n] && n !== (me && me.name)) changed.push(n);
      pins[n] = keys[n];
    }
    localStorage.setItem('wt.pins', JSON.stringify(pins));
    if (changed.length) {
      var old = []; try { old = JSON.parse(localStorage.getItem('wt.changed') || '[]'); } catch (e) { old = []; }
      changed.forEach(function (n) { if (old.indexOf(n) < 0) old.push(n); });
      localStorage.setItem('wt.changed', JSON.stringify(old));
      status(('Warning: security key of ' + changed.join(', ') + ' changed. Check in settings.'));
    }
    cb(null);
  });
}
function readable(msg) {
  if (msg && msg.t && msg.f === 'watchietalkie') return msg.t;   // Systemnachricht (Klartext vom Server)
  if (!msg || !msg.e) return '';
  var pk = msg.f === (me && me.name) ? E2E.publicKey() : keys[msg.f];
  var t = pk ? E2E.decrypt(msg.e, pk) : null;
  return t === null ? '[unreadable]' : t;
}
/* Die anderen Teilnehmer*innen eines Chats */
function chatNames(cid) {
  var names = [];
  if (cid.charAt(0) === 'u') names = [cid.slice(2)];
  else (me && me.groups || []).forEach(function (g) { if ('g.' + g.id === cid) names = g.members.filter(function (n) { return n !== me.name; }); });
  return names;
}
/* Sprachnachricht in diesen Chat möglich? Eigene Uhr und alle Gegenüber haben Lautsprecher und Mikrofon, Server erlaubt es */
function voiceOk(cid) {
  if (!canRecord() || !hasSpeaker() || cid === SYS_CID || !(me && me.server && me.server.audioSec > 0)) return false;
  var names = chatNames(cid);
  return names.length > 0 && names.every(function (n) { return voiceNames.indexOf(n) >= 0; });
}
/* Text einer Sprachnachricht auf der Uhr. Uhren ohne Lautsprecher bekommen Sprachnachrichten gar nicht erst angezeigt
   (normal kommen dort keine an: der Knopf erscheint nur, wenn alle Gegenüber abspielen können). */
function voiceLabel(a) { return (sysEmoji() ? '\uD83D\uDD0A ' : '') + 'Voice message ' + AUDIO.fmt(AUDIO.durationDs(a)); }
function hiddenVoice(msg) { return !!(msg && msg.a) && !hasSpeaker(); }
/* Empfänger eines Chats mit Schlüsseln; fehlende Schlüssel werden gemeldet */
function recipients(cid) {
  var names = chatNames(cid);
  var r = {}, missing = [];
  r[me.name] = E2E.publicKey();
  names.forEach(function (n) { if (keys[n]) r[n] = keys[n]; else missing.push(n); });
  return { keys: r, missing: missing, total: names.length };
}
function changedList() { try { return JSON.parse(localStorage.getItem('wt.changed') || '[]'); } catch (e) { return []; } }

/* Liste konnte nicht geladen werden: bei Server-/Netzproblemen automatisch neu versuchen.
   Steht schon eine Liste auf der Uhr, bleibt sie stehen und es wird still weiter versucht. */
function listFailed(err) {
  if (!transient(err)) {
    retryDone('list');
    toWatch({ CMD: C.LIST_ITEM, IDX: 0, COUNT: 0 });
    listOk = false;
    return status(err.status === 401 ? 'Login invalid. Please set up again in the settings.' : err.message);
  }
  var s = retryLater('list', loadChats);
  if (listOk) return;
  toWatch({ CMD: C.LIST_ITEM, IDX: 0, COUNT: 0 });
  status(errText(err) + '. Retrying in ' + s + ' s ... (SELECT: retry now)');
}

function loadChats() {
  if (!token) {
    toWatch({ CMD: C.LIST_ITEM, IDX: 0, COUNT: 0 });
    status('Not set up yet. Open the WatchieTalkie2 settings in the Pebble app.');
    return;
  }
  if (!listOk) status('Loading chats ...');   // Uhr zeigt bis dahin „Connecting to phone …“
  api('GET', '/v1/me', null, function (err, m) {
    if (err) return listFailed(err);
    me = m;
    var dev = { spk: hasSpeaker(), rec: canRecord() };   // im Hintergrund: kann diese Uhr Sprachnachrichten abspielen/aufnehmen?
    if (!m.dev || m.dev.spk !== dev.spk || m.dev.rec !== dev.rec) api('PUT', '/v1/me', { dev: dev }, function () {});
    sendQuickReplies();
    if (!E2E.ready()) {
      toWatch({ CMD: C.LIST_ITEM, IDX: 0, COUNT: 0 });
      return status('Keys missing. Please open the settings once and save.');
    }
    if (m.pubKey !== E2E.publicKey()) api('PUT', '/v1/me', { pubKey: E2E.publicKey() }, function () {});
    loadKeys(function () { api('GET', '/v1/chats', null, function (err2, c) {
      if (err2) return listFailed(err2);
      retryDone('list');
      listOk = true;
      if (seq < 0) seq = c.seq;
      var items = [];
      m.invitesIn.forEach(function (n) { items.push({ id: 'u.' + n, title: n, kind: K.CONTACT_INVITE, unread: 0, text: '' }); });
      m.groupInvites.forEach(function (g) { items.push({ id: 'g.' + g.id, title: g.title, kind: K.GROUP_INVITE, unread: 0, text: '' }); });
      c.chats.forEach(function (ch) {
        var prev = ch.last && !hiddenVoice(ch.last) ? (ch.group && ch.last.f !== m.name ? ch.last.f + ': ' : (ch.last.f === m.name ? 'You: ' : '')) + (ch.last.a ? voiceLabel(ch.last.a) : readable(ch.last)) : (ch.group ? 'Group' : '');
        if (!ch.group && changedList().indexOf(ch.title) >= 0) prev = '! Key changed';
        items.push({ id: ch.id, title: ch.title, kind: K.CHAT, unread: Math.min(ch.unread, 99), text: prev });
      });
      lastInvites = c.invites;
      var max = platform() === 'aplite' ? 12 : 20;
      items = items.slice(0, max);
      if (!items.length) {
        toWatch({ CMD: C.LIST_ITEM, IDX: 0, COUNT: 0 });
        return status(('Hi ' + m.name + '! No contacts yet - invite friends in the settings. Press SELECT for a test message.'));
      }
      items.forEach(function (it, i) {
        toWatch({ CMD: C.LIST_ITEM, IDX: i, COUNT: items.length, CHAT: it.id, TITLE: trunc(it.title, 25), TEXT: trunc(it.text, 43), UNREAD: it.unread, KIND: it.kind,
          FLAGS: it.kind === K.CHAT && voiceOk(it.id) ? 1 : 0 });
      });
    }); });
  });
}

/* Nachricht für die Uhr; Sprachnachrichten mit MID (zum Abspielen), DUR (Zehntelsekunden) und FLAGS-Bit 4 */
var audioMsgs = {};          // Nachrichten-Nummer → { chat, f, e } für Sprachnachrichten (zum Entschlüsseln beim Abspielen)
function watchMsg(msg, cid, bytes) {
  var d = { TEXT: msg.a ? voiceLabel(msg.a) : msgText(readable(msg), bytes), FLAGS: (msg.f === (me && me.name) ? 1 : 0) | (msg.v ? 2 : 0), TS: msgTs(msg) };
  if (msg.a) {
    audioMsgs[msg.id] = { chat: cid, f: msg.f, e: msg.e };
    if (hasSpeaker()) { d.FLAGS |= 4; d.MID = msg.id; d.DUR = AUDIO.durationDs(msg.a); }
  }
  return d;
}
function loadMessages(cid) {
  api('GET', '/v1/chats/' + cid + '/messages?limit=' + maxMsgs(), null, function (err, r) {
    if (openChat !== cid) return;
    if (err && !transient(err)) return status(err.message);
    if (err) {
      var s = retryLater('msgs', function () { if (openChat === cid) loadMessages(cid); });
      return status(errText(err) + '. Retrying in ' + s + ' s ...');
    }
    retryDone('msgs');
    var all = r.msgs || [];
    if (all.length) api('POST', '/v1/chats/' + cid + '/read', { upTo: all[all.length - 1].id }, function () {});
    var msgs = all.filter(function (msg) { return !hiddenVoice(msg); });
    if (!msgs.length) { toWatch({ CMD: C.MSG_ITEM, CHAT: cid, IDX: 0, COUNT: 0 }); return; }
    var bytes = platform() === 'aplite' ? 200 : 400;
    msgs.forEach(function (msg, i) {
      toWatch(Object.assign({ CMD: C.MSG_ITEM, CHAT: cid, IDX: i, COUNT: msgs.length, FROM: msg.f }, watchMsg(msg, cid, bytes)));
    });
  });
}

function sendMessage(cid, text, voice) {
  var fail = function (msg) { toWatch({ CMD: C.SENT, FLAGS: 0, TEXT: trunc(msg, 60) }); };
  if (!me || !E2E.ready()) return fail('Not set up');
  if (cid === SYS_CID) return echoText(text);
  var r = recipients(cid);
  if (r.total && r.missing.length === r.total) return fail(r.missing.join(', ') + ' must open WatchieTalkie2 first');
  var e;
  try { e = E2E.encrypt(String(text).slice(0, TEXT_MAX), r.keys); } catch (x) { return fail('Encryption failed'); }
  api('POST', '/v1/chats/' + cid + '/messages', { e: e, voice: !!voice }, function (err) {
    toWatch(err ? { CMD: C.SENT, FLAGS: 0, TEXT: trunc(errText(err), 60) } : { CMD: C.SENT, FLAGS: 1 });
  });
}

/* Wie der Server: jede*r bekommt nur den eigenen Umschlag (e.k) */
function selfEnv(e) { return { v: e.v, n: e.n, c: e.c, k: e.k.self }; }
/* Test im System-Chat: Text an einen selbst verschlüsseln, entschlüsseln und als Echo zurückgeben (geht nicht an den Server) */
function echoText(text) {
  var t = String(text).slice(0, TEXT_MAX);
  if (E2E.ready()) {
    try { t = E2E.decrypt(selfEnv(E2E.encrypt(t, { self: E2E.publicKey() })), E2E.publicKey()); } catch (x) { t = null; }
    if (t === null) return toWatch({ CMD: C.SENT, FLAGS: 0, TEXT: 'Encryption test failed' });
  }
  toWatch({ CMD: C.SENT, FLAGS: 1 });
  setTimeout(function () {
    toWatch({ CMD: C.NEW_MSG, CHAT: SYS_CID, FROM: 'WatchieTalkie', TEXT: msgText('Echo: ' + t, platform() === 'aplite' ? 200 : 400),
      FLAGS: 0, TS: Math.floor(Date.now() / 1000) });
  }, 800);
}

/* ------------------------------------------------------ Sprachnachrichten -- */
/* Aufnehmen: die Uhr streamt ihr Mikrofon (mic_stream_to_phone_start) hierher; C.REC_END sagt, ob gesendet oder verworfen wird */
var rec = null;              // { r: Recorder, stopped, send: Chat-ID, timer }
Pebble.addEventListener('audiostreamstart', function (e) {
  var sec = (me && me.server && me.server.audioSec) || 30;
  rec = { r: new AUDIO.Recorder(e && e.sampleRate || 16000, sec), stopped: false, send: '', timer: null };
  echo = null; echoWant = 0;
});
Pebble.addEventListener('audiostream', function (e) { if (rec && !rec.stopped && e && e.data) rec.r.push(e.data); });
Pebble.addEventListener('audiostreamstop', function () { if (!rec) return; rec.stopped = true; if (rec.send) finishRec(); });
function recEnd(cid, send) {
  if (!rec) { if (send) { toWatch({ CMD: C.SENT, FLAGS: 0, TEXT: 'No audio received' }); if (isEcho(cid)) echoDone({ err: 'No audio received' }); } return; }
  if (!send) { rec = null; return; }
  rec.send = cid;
  if (rec.stopped) finishRec();
  else rec.timer = setTimeout(finishRec, 1500);   // letzte Blöcke abwarten, falls 'audiostreamstop' ausbleibt
}
function finishRec() {
  var r = rec; rec = null;
  if (!r) return;
  clearTimeout(r.timer);
  var cid = r.send, fail = function (msg) { toWatch({ CMD: C.SENT, FLAGS: 0, TEXT: trunc(msg, 60) }); };
  if (isEcho(cid)) return echoRec(r.r);
  if (r.r.seconds() < 0.5) return fail('Voice message too short');
  if (!me || !E2E.ready()) return fail('Not set up');
  var k = recipients(cid);
  if (k.total && k.missing.length === k.total) return fail(k.missing.join(', ') + ' must open WatchieTalkie2 first');
  var out;
  try {
    var bytes = r.r.finish();
    out = E2E.encryptAudio('\uD83C\uDFA4 Voice message ' + AUDIO.fmt(r.r.seconds() * 10), bytes, k.keys);
  } catch (x) { return fail('Encryption failed'); }
  api('POST', '/v1/chats/' + cid + '/audio', out, function (err) {
    toWatch(err ? { CMD: C.SENT, FLAGS: 0, TEXT: trunc(errText(err), 60) } : { CMD: C.SENT, FLAGS: 1 });
  });
}
/* Sprachtest (Echo): kodieren, an einen selbst verschlüsseln, wieder entschlüsseln und gleich abspielen – ohne Server.
   Die Uhr öffnet nach dem Senden die Wiedergabe (C.PLAY mit ECHO_MID); ist das Echo noch nicht fertig, wartet sie. */
var echo = null, echoWant = 0;   // { bytes } oder { err } · angeforderte Bytes, solange das Echo noch nicht fertig ist
function isEcho(cid) { return cid === ECHO_CID || cid === SYS_CID; }
function echoRec(recorder) {
  if (recorder.seconds() < 0.5) return echoDone({ err: 'Voice message too short' });
  var b;
  try {
    b = recorder.finish();
    if (E2E.ready()) {
      var out = E2E.encryptAudio('\uD83C\uDFA4 Voice test', b, { self: E2E.publicKey() });
      b = E2E.decryptAudio(selfEnv(out.e), E2E.publicKey(), out.audio);
    }
  } catch (x) { b = null; }
  if (!b || b[0] !== 1 || b.length < 2) return echoDone({ err: 'Encryption test failed' });
  toWatch({ CMD: C.SENT, FLAGS: 1 });
  echoDone({ bytes: b.subarray(1) });
}
function echoDone(res) {
  if (res.err) toWatch({ CMD: C.SENT, FLAGS: 0, TEXT: trunc(res.err, 60) });
  echo = res;
  if (play && play.mid === ECHO_MID) play = null;
  if (echoWant) { var w = echoWant; echoWant = 0; startPlay(ECHO_MID, w); }
}

/* Abspielen: Audiodaten holen, entschlüsseln und stückweise an die Uhr geben. Die Uhr fordert Bereiche an (C.AUD_MORE von–bis),
   sobald in ihrem Puffer Platz ist – so läuft nichts über und es geht nichts verloren. */
var CHUNK = 1500;
var play = null;             // { mid, bytes (ADPCM ohne Versionsbyte) }
function audErr(mid, msg) { toWatch({ CMD: C.AUD_DATA, MID: mid, IDX: 0, COUNT: 0, TEXT: trunc(msg, 60) }); }
function sendAudio(mid, from, to) {
  if (!play || play.mid !== mid) return;
  to = Math.min(to, play.bytes.length);
  for (var o = from; o < to; o += CHUNK) {
    toWatch({ CMD: C.AUD_DATA, MID: mid, IDX: o, COUNT: play.bytes.length, AUD: Array.prototype.slice.call(play.bytes.subarray(o, Math.min(o + CHUNK, to))) });
  }
}
/* Noch nicht gesendete Audiostücke verwerfen (das gerade laufende bleibt, pump() nimmt es nach der Antwort heraus) */
function dropAudio() { queue = queue.filter(function (d, i) { return (sending && i === 0) || d.CMD !== C.AUD_DATA; }); }
function startPlay(mid, first) {
  dropAudio();
  if (!mid) return;                                  // Uhr hat das Abspielen beendet
  if (play && play.mid === mid) return sendAudio(mid, 0, first);
  if (mid === ECHO_MID) {
    if (!echo) { echoWant = first; return; }        // Echo wird noch kodiert
    if (echo.err) return audErr(mid, echo.err);
    play = { mid: mid, bytes: echo.bytes };
    return sendAudio(mid, 0, first);
  }
  var m = audioMsgs[mid];
  if (!m) return audErr(mid, 'Voice message not found');
  api('GET', '/v1/chats/' + m.chat + '/audio/' + mid, null, function (err, r) {
    if (err) return audErr(mid, errText(err));
    var pk = m.f === (me && me.name) ? E2E.publicKey() : keys[m.f];
    var b = pk ? E2E.decryptAudio(m.e, pk, r.audio) : null;
    if (!b || b[0] !== 1 || b.length < 2) return audErr(mid, '[unreadable]');
    play = { mid: mid, bytes: b.subarray(1) };
    sendAudio(mid, 0, first);
  });
}

/* Eigene letzte Nachricht im Chat löschen (verschwindet für alle), danach Chat neu laden */
function deleteLast(cid) {
  var fail = function (msg) { toWatch({ CMD: C.SENT, FLAGS: 0, TEXT: trunc(msg, 60) }); };
  if (!me) return fail('Not set up');
  if (cid === SYS_CID) return fail('This chat is read-only');
  api('GET', '/v1/chats/' + cid + '/messages', null, function (err, r) {
    if (err) return fail(err.message);
    var mine = (r.msgs || []).filter(function (msg) { return msg.f === me.name; }).pop();
    if (!mine) return fail('No message of yours to delete');
    api('DELETE', '/v1/chats/' + cid + '/messages/' + mine.id, null, function (err2) {
      if (err2) return fail(err2.message);
      status('Message deleted');
      if (openChat === cid) loadMessages(cid);
    });
  });
}

/* Testnachricht vom Server anfordern – kommt wie eine echte Nachricht über das Polling */
function requestTest() {
  if (!token) return status('Not set up yet. Open the WatchieTalkie2 settings in the Pebble app.');
  if (!me || !listOk) { status('Loading ...'); return loadChats(); }   // Liste fehlt noch (Serverfehler): SELECT = sofort neu versuchen
  status('Requesting test message ...');
  api('POST', '/v1/test', { delay: 0 }, function (err) { if (err) status(err.message); });
}

function answerInvite(cid, accept) {
  var n = cid.slice(2);
  var done = function (err) { if (err) status(err.message); loadChats(); };
  if (cid.charAt(0) === 'u') api(accept ? 'POST' : 'DELETE', '/v1/contacts/' + n + (accept ? '/accept' : ''), null, done);
  else api(accept ? 'POST' : 'DELETE', '/v1/groups/' + n + (accept ? '/accept' : ''), null, done);
}

/* ---------------------------------------------------------------- Polling -- */
/* Long-Polling, nur solange die App offen ist: eine Anfrage wartet bis zu 25 s auf dem Server und kommt
   sofort zurück, wenn etwas Neues da ist. Spart Funk (Akku) gegenüber festen Intervallen und ist schneller. */
var polling = false;
function schedulePoll(delay) {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(poll, delay || 0);
}
function poll() {
  if (polling) return;
  if (!token || seq < 0) return schedulePoll(3000);
  polling = true;
  api('GET', '/v1/poll?wait=25&since=' + seq + '&invites=' + lastInvites, null, function (err, r) {
    polling = false;
    if (err) return schedulePoll(15000);              // offline oder Server weg: in Ruhe erneut versuchen
    var fresh = [];
    if (r.seq >= seq) {
      fresh = (r.msgs || []).filter(function (msg) { return msg.id > seq; });
      fresh.forEach(function (msg) {
        if (!hiddenVoice(msg)) toWatch(Object.assign({ CMD: C.NEW_MSG, CHAT: msg.chat, FROM: msg.f }, watchMsg(msg, msg.chat, platform() === 'aplite' ? 200 : 400)));
        if (msg.chat === openChat) api('POST', '/v1/chats/' + msg.chat + '/read', { upTo: msg.id }, function () {});
      });
      seq = Math.max(seq, r.seq);
    }
    var invitesChanged = r.invites !== lastInvites;
    lastInvites = r.invites;
    var del = r.del || [];                               // Chats, in denen jemand eine Nachricht gelöscht hat
    if (openChat && del.indexOf(openChat) >= 0) loadMessages(openChat);
    if (fresh.length || invitesChanged || del.length) loadChats();
    schedulePoll(500);
  });
}

/* Piep an/aus direkt auf der Uhr (langes SELECT in der Liste) – gleiche Einstellung wie auf der Einstellungsseite */
function setBeep(on) {
  if (!token) return;
  api('PUT', '/v1/me', { cfg: { beep: on } }, function (err, r) { if (!err && r) me = r; });
}

/* ---------------------------------------------------------- Timeline-Token -- */
function registerTimeline() {
  if (!token || typeof Pebble.getTimelineToken !== 'function') return;
  Pebble.getTimelineToken(function (tl) {
    if (!tl || tl === localStorage.getItem('wt.tl.' + token.slice(0, 8))) return;
    api('PUT', '/v1/me', { timelineToken: tl }, function (err) {
      if (!err) localStorage.setItem('wt.tl.' + token.slice(0, 8), tl);
    });
  }, function () { /* kein Timeline-Token (z. B. nicht aus dem Store installiert) */ });
}

/* ---------------------------------------------------------------- Ereignisse -- */
Pebble.addEventListener('ready', function () {
  sendLook();
  loadChats();
  registerTimeline();
  schedulePoll();
});

Pebble.addEventListener('appmessage', function (e) {
  var p = e.payload || {};
  var cmd = p.CMD, cid = p.CHAT || '';
  if (cmd === C.READY) loadChats();
  else if (cmd === C.OPEN) { openChat = cid; loadMessages(cid); }
  else if (cmd === C.CLOSE) { openChat = ''; retryDone('msgs'); loadChats(); }
  else if ((cmd === C.SEND || cmd === C.SEND_VOICE) && p.TEXT) sendMessage(cid, p.TEXT, cmd === C.SEND_VOICE);
  else if (cmd === C.ACCEPT) answerInvite(cid, true);
  else if (cmd === C.DECLINE) answerInvite(cid, false);
  else if (cmd === C.TEST) requestTest();
  else if (cmd === C.BEEP) setBeep(p.TEXT === '1');
  else if (cmd === C.DELETE) deleteLast(cid);
  else if (cmd === C.PAUSE) setPause(p.TEXT === '1');
  else if (cmd === C.REC_END) recEnd(cid, p.TEXT === '1');
  else if (cmd === C.PLAY) startPlay(p.MID || 0, p.COUNT || 4000);
  else if (cmd === C.AUD_MORE) sendAudio(p.MID, p.IDX, p.COUNT);
});

Pebble.addEventListener('showConfiguration', function () {
  var pins = {}, fps = {};
  try { pins = JSON.parse(localStorage.getItem('wt.pins') || '{}'); } catch (e) { pins = {}; }
  for (var n in pins) fps[n] = E2E.fingerprint(pins[n]);
  var data = { server: server, token: token, platform: platform(), hasKey: E2E.ready(), sk: localStorage.getItem('wt.sk') || '',
    fp: E2E.ready() ? E2E.fingerprint(E2E.publicKey()) : '', fps: fps, changed: changedList(), look: getLook() };
  Pebble.openURL(CONFIG_URL + '?v=' + Date.now() + '#' + encodeURIComponent(JSON.stringify(data)));
});

Pebble.addEventListener('webviewclosed', function (e) {
  if (!e || !e.response) return;
  var d;
  try { d = JSON.parse(decodeURIComponent(e.response)); } catch (x) { try { d = JSON.parse(e.response); } catch (y) { return; } }
  if (!d || typeof d !== 'object') return;
  if (typeof d.server === 'string' && /^https?:\/\//.test(d.server)) { server = d.server.replace(/\/$/, ''); localStorage.setItem('wt.server', server); }
  if (typeof d.token === 'string' && (d.token === '' || /^[a-f0-9]{64}$/.test(d.token))) { token = d.token; localStorage.setItem('wt.token', token); }
  if (typeof d.sk === 'string' && d.sk) E2E.setKeys(d.sk, d.seed || '');
  if (d.ackChanged) localStorage.removeItem('wt.changed');
  if (d.look && typeof d.look === 'object') { localStorage.setItem('wt.look', JSON.stringify(d.look)); sendLook(); }
  seq = -1; me = null; listOk = false;
  loadChats();
  registerTimeline();
});
