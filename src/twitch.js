// dbDash – Twitch-Chat lesen (anonym, ohne Anmeldung)
// Twitch-Chat läuft über IRC per WebSocket. Mit einem Namen „justinfan<zahl>“ darf man ohne Konto mitlesen
// (nur lesen, nicht schreiben). Mit den „Tags“ liefert Twitch Anzeigename, Namensfarbe, Abzeichen und Emote-Stellen.
'use strict';

const WebSocket = require('ws');

const URL = 'wss://irc-ws.chat.twitch.tv:443';

// Kanalname aus Eingabe lesen: „Name“, „#name“ oder „https://www.twitch.tv/name“
function parseChannel(s) {
  s = String(s || '').trim().toLowerCase();
  const m = s.match(/twitch\.tv\/([a-z0-9_]+)/);
  if (m) s = m[1];
  s = s.replace(/^[#@]/, '');
  return /^[a-z0-9_]{2,25}$/.test(s) ? s : '';
}

// Wert in IRC-Tags entschlüsseln (\s = Leerzeichen, \: = ; usw.)
function unescapeTag(v) {
  return v.replace(/\\(.)/g, (_, c) => ({ s: ' ', ':': ';', '\\': '\\', r: '\r', n: '\n' }[c] ?? c));
}

// Eine IRC-Zeile zerlegen: @tags :prefix BEFEHL params :text
function parseLine(line) {
  const out = { tags: {}, prefix: '', command: '', params: [], text: '' };
  let rest = line;
  if (rest.startsWith('@')) {
    const sp = rest.indexOf(' ');
    for (const kv of rest.slice(1, sp).split(';')) {
      const eq = kv.indexOf('=');
      if (eq < 0) out.tags[kv] = ''; else out.tags[kv.slice(0, eq)] = unescapeTag(kv.slice(eq + 1));
    }
    rest = rest.slice(sp + 1);
  }
  if (rest.startsWith(':')) {
    const sp = rest.indexOf(' ');
    out.prefix = rest.slice(1, sp);
    rest = rest.slice(sp + 1);
  }
  const ti = rest.indexOf(' :');
  if (ti >= 0) { out.text = rest.slice(ti + 2); rest = rest.slice(0, ti); }
  const parts = rest.split(' ').filter(Boolean);
  out.command = parts.shift() || '';
  out.params = parts;
  return out;
}

// Emote-Tag „25:0-4,12-16/1902:6-10“ → Textstücke: [{ t: 'text' } | { e: 'id', t: 'Kappa' }]
// Twitch zählt Zeichen als Unicode-Codepunkte (Emojis = 1 Zeichen) → Array.from
function splitEmotes(text, emotesTag) {
  const chars = Array.from(text);
  const spots = [];
  for (const part of String(emotesTag || '').split('/')) {
    const [id, ranges] = part.split(':');
    if (!id || !ranges || !/^[\w-]+$/.test(id)) continue;
    for (const r of ranges.split(',')) {
      const [a, b] = r.split('-').map(Number);
      if (a >= 0 && b >= a && b < chars.length) spots.push({ a, b, id });
    }
  }
  spots.sort((x, y) => x.a - y.a);
  const out = [];
  let pos = 0;
  for (const s of spots) {
    if (s.a < pos) continue; // überlappend (sollte nicht vorkommen)
    if (s.a > pos) out.push({ t: chars.slice(pos, s.a).join('') });
    out.push({ e: s.id, t: chars.slice(s.a, s.b + 1).join('') });
    pos = s.b + 1;
  }
  if (pos < chars.length) out.push({ t: chars.slice(pos).join('') });
  return out;
}

// Abzeichen, die angezeigt werden (Bilder bräuchten einen Twitch-Zugang → eigene kleine Zeichen im Overlay)
const BADGES = ['broadcaster', 'moderator', 'vip', 'subscriber', 'founder'];

// PRIVMSG in eine Chat-Nachricht für das Overlay umwandeln
function toMessage(p) {
  let text = p.text;
  let action = false;
  // „/me Text“ kommt als \x01ACTION Text\x01
  const m = text.match(/^\x01ACTION (.*)\x01?$/);
  if (m) { text = m[1].replace(/\x01$/, ''); action = true; }
  const color = /^#[0-9a-f]{6}$/i.test(p.tags.color || '') ? p.tags.color : '';
  const login = (p.prefix.split('!')[0] || '').toLowerCase();
  // „founder“ (erste Abonnenten) wird wie ein Abo angezeigt
  const badges = [...new Set(String(p.tags.badges || '').split(',').map((b) => b.split('/')[0]).filter((b) => BADGES.includes(b))
    .map((b) => (b === 'founder' ? 'subscriber' : b)))];
  return {
    id: p.tags.id || String(Date.now() + Math.random()),
    user: p.tags['user-id'] || login,
    login,
    name: p.tags['display-name'] || login,
    color,
    badges,
    action,
    parts: splitEmotes(text, p.tags.emotes),
    time: Date.now(),
  };
}

class TwitchChat {
  // onEvent(ev): { type: 'add', msg } | { type: 'del', id } | { type: 'clear', user? } | { type: 'status' }
  constructor(onEvent) {
    this.onEvent = onEvent || (() => {});
    this.channel = '';
    this.ws = null;
    this.status = 'off';       // off | connecting | joined | notfound | error
    this.retry = 0;
    this.timers = [];
  }

  setChannel(ch) {
    ch = parseChannel(ch);
    if (ch === this.channel && (this.ws || !ch)) return;
    this.channel = ch;
    this.onEvent({ type: 'clear' });
    this.close();
    this.retry = 0;
    if (ch) this.connect(); else this.setStatus('off');
  }

  setStatus(s) { if (this.status !== s) { this.status = s; this.onEvent({ type: 'status' }); } }
  info() { return { channel: this.channel, status: this.status }; }

  clearTimers() { for (const t of this.timers) clearTimeout(t); this.timers = []; }
  later(fn, ms) { const t = setTimeout(fn, ms); this.timers.push(t); return t; }

  close() {
    this.clearTimers();
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      ws.removeAllListeners();
      ws.on('error', () => {});
      try { ws.terminate(); } catch { /* schon zu */ }
    }
  }

  connect() {
    this.close();
    if (!this.channel) return;
    this.setStatus('connecting');
    const ws = new WebSocket(URL);
    this.ws = ws;
    let buf = '';
    ws.on('open', () => {
      ws.send('CAP REQ :twitch.tv/tags twitch.tv/commands');
      ws.send('PASS SCHMOOPIIE');
      ws.send('NICK justinfan' + (10000 + Math.floor(Math.random() * 80000)));
      ws.send('JOIN #' + this.channel);
      // ohne ROOMSTATE gibt es den Kanal vermutlich nicht (Tippfehler?)
      this.later(() => { if (this.status === 'connecting') this.setStatus('notfound'); }, 10000);
    });
    ws.on('message', (data) => {
      buf += data.toString();
      const lines = buf.split('\r\n');
      buf = lines.pop();
      for (const l of lines) if (l) this.handle(l);
    });
    // Lebenszeichen: Twitch schickt etwa alle 5 Minuten PING; bleibt alles still, neu verbinden
    this.alive = Date.now();
    const watch = () => {
      if (this.ws !== ws) return;
      if (Date.now() - this.alive > 6 * 60 * 1000) { this.reconnect(); return; }
      this.later(watch, 30000);
    };
    this.later(watch, 30000);
    ws.on('error', () => {});
    ws.on('close', () => { if (this.ws === ws) { this.ws = null; this.setStatus('error'); this.reconnect(); } });
  }

  // neu verbinden, mit wachsender Wartezeit (1, 2, 4 … max. 60 s)
  reconnect() {
    this.close();
    if (!this.channel) return;
    const wait = Math.min(60000, 1000 * 2 ** this.retry++);
    this.later(() => this.connect(), wait);
  }

  handle(line) {
    this.alive = Date.now();
    const p = parseLine(line);
    switch (p.command) {
      case 'PING': this.ws && this.ws.send('PONG :' + p.text); break;
      case 'RECONNECT': this.reconnect(); break;
      case 'ROOMSTATE': this.retry = 0; this.setStatus('joined'); break;
      case 'PRIVMSG': {
        this.onEvent({ type: 'add', msg: toMessage(p) });
        break;
      }
      // Moderation: gelöschte Nachricht bzw. gesperrter Nutzer / ganzer Chat geleert
      case 'CLEARMSG': {
        this.onEvent({ type: 'del', id: p.tags['target-msg-id'] });
        break;
      }
      case 'CLEARCHAT': {
        this.onEvent({ type: 'clear', user: p.tags['target-user-id'] || '', login: (p.text || '').toLowerCase() });
        break;
      }
      case 'NOTICE':
        if (/suspended|banned|does not exist/i.test(p.text) || /msg_channel_suspended/.test(p.tags['msg-id'] || '')) this.setStatus('notfound');
        break;
    }
  }
}

// Demo-Chat: ein paar Zuschauer schreiben, solange der Demo-Modus läuft und kein Kanal eingetragen ist
const DEMO_USERS = [
  ['RennFuchs_77', '#ff7f50', ['subscriber']], ['apex_hunter', '#1e90ff', []], ['Boxenluder', '#9acd32', ['vip']],
  ['LateBrakeLarry', '#daa520', ['subscriber']], ['spotter_sam', '#00ced1', ['moderator']], ['Kurvenkratzer', '#ff69b4', []],
  ['GT3_Gabi', '#b57bff', ['subscriber']], ['slipstream42', '#2e8b57', []],
];
const DEMO_LINES = {
  de: ['Was für ein Überholmanöver! 🔥', 'Wie viel Sprit hast du noch?', 'Der Typ hinter dir ist ganz schön nah 👀', 'gg', 'Welches Setup fährst du?',
    'Reifen sehen noch gut aus', 'Sauber durch die Schikane', 'Box diese Runde?', 'LETS GOOO', 'Der LMP2 kommt gleich zum Überrunden', 'Schöne Linie!', 'Hallo aus Wien 👋'],
  en: ['What a move! 🔥', 'How much fuel is left?', 'That guy behind you is close 👀', 'gg', 'What setup are you running?',
    'Tyres still look good', 'Clean through the chicane', 'Box this lap?', 'LETS GOOO', 'LMP2 coming through to lap you', 'Nice line!', 'Hello from London 👋'],
};
class DemoChat {
  constructor(onAdd) { this.onAdd = onAdd; this.next = 0; this.n = 0; this.lang = 'de'; }
  step(now) {
    // beim Start gleich ein paar Nachrichten, damit das Overlay nicht leer ist
    if (!this.n) for (let i = 0; i < 4; i++) this.add(now);
    if (now < this.next) return;
    this.next = now + 2500 + Math.random() * 4500;
    this.add(now);
  }
  add(now) {
    const [name, color, badges] = DEMO_USERS[Math.floor(Math.random() * DEMO_USERS.length)];
    const lines = DEMO_LINES[this.lang] || DEMO_LINES.en;
    const text = lines[this.n++ % lines.length];
    this.onAdd({ id: 'demo' + this.n, user: name.toLowerCase(), login: name.toLowerCase(), name, color, badges, action: false, parts: [{ t: text }], time: now });
  }
}

module.exports = { TwitchChat, DemoChat, parseChannel, parseLine, splitEmotes, toMessage };
