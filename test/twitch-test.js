// Twitch-Chat: IRC-Zeilen zerlegen, Emotes, Kanalnamen, Moderation – ohne Netzwerk
'use strict';
const assert = require('assert');
const { TwitchChat, DemoChat, parseChannel, parseLine, splitEmotes, toMessage } = require('../src/twitch');

// Kanalname aus verschiedenen Eingaben
assert.strictEqual(parseChannel('DannerBam'), 'dannerbam');
assert.strictEqual(parseChannel(' #dannerbam '), 'dannerbam');
assert.strictEqual(parseChannel('https://www.twitch.tv/Danner_Bam?x=1'), 'danner_bam');
assert.strictEqual(parseChannel('twitch.tv/abc123'), 'abc123');
assert.strictEqual(parseChannel('ungültig name'), '');
assert.strictEqual(parseChannel(''), '');

// IRC-Zeile mit Tags (inkl. maskierter Werte)
const line = '@badges=moderator/1,subscriber/12;color=#1E90FF;display-name=Renn\\sFuchs;emotes=25:6-10;id=abc-1;user-id=42 '
  + ':rennfuchs!rennfuchs@rennfuchs.tmi.twitch.tv PRIVMSG #dannerbam :Hallo Kappa wie gehts';
const p = parseLine(line);
assert.strictEqual(p.command, 'PRIVMSG');
assert.deepStrictEqual(p.params, ['#dannerbam']);
assert.strictEqual(p.tags['display-name'], 'Renn Fuchs');
assert.strictEqual(p.text, 'Hallo Kappa wie gehts');

const m = toMessage(p);
assert.strictEqual(m.id, 'abc-1');
assert.strictEqual(m.user, '42');
assert.strictEqual(m.login, 'rennfuchs');
assert.strictEqual(m.color, '#1E90FF');
assert.deepStrictEqual(m.badges, ['moderator', 'subscriber']);
assert.deepStrictEqual(m.parts, [{ t: 'Hallo ' }, { e: '25', t: 'Kappa' }, { t: ' wie gehts' }]);
assert.strictEqual(m.action, false);

// Emotes nach Emojis: Twitch zählt Codepunkte, nicht UTF-16-Einheiten
assert.deepStrictEqual(splitEmotes('🔥🔥 Kappa', '25:3-7'), [{ t: '🔥🔥 ' }, { e: '25', t: 'Kappa' }]);
// mehrere Emotes, unsortiert, ungültige Stellen ignoriert
assert.deepStrictEqual(splitEmotes('Kappa x Kappa', '25:8-12,0-4/99:50-60'), [{ e: '25', t: 'Kappa' }, { t: ' x ' }, { e: '25', t: 'Kappa' }]);
// gefährliche Emote-ID wird nicht übernommen
assert.deepStrictEqual(splitEmotes('abc', '"><x:0-2'), [{ t: 'abc' }]);

// /me-Nachricht, Farbe ungültig, founder = Abo
const me = toMessage(parseLine('@badges=founder/0;color=red;display-name=Sam;id=x2 :sam!sam@sam PRIVMSG #c :\x01ACTION winkt\x01'));
assert.strictEqual(me.action, true);
assert.deepStrictEqual(me.parts, [{ t: 'winkt' }]);
assert.strictEqual(me.color, '');
assert.deepStrictEqual(me.badges, ['subscriber']);

// Ablauf mit nachgebauter Verbindung: PING, ROOMSTATE, Nachricht, Löschen, Sperre
const events = [];
const chat = new TwitchChat((ev) => events.push(ev));
const sent = [];
chat.ws = { send: (s) => sent.push(s) };
chat.channel = 'dannerbam';
chat.handle('PING :tmi.twitch.tv');
assert.deepStrictEqual(sent, ['PONG :tmi.twitch.tv']);
chat.handle('@room-id=1 :tmi.twitch.tv ROOMSTATE #dannerbam');
assert.strictEqual(chat.status, 'joined');
chat.handle(line);
assert.strictEqual(events.filter((e) => e.type === 'add').length, 1);
chat.handle('@target-msg-id=abc-1 :tmi.twitch.tv CLEARMSG #dannerbam :Hallo');
assert.deepStrictEqual(events.at(-1), { type: 'del', id: 'abc-1' });
chat.handle('@target-user-id=42 :tmi.twitch.tv CLEARCHAT #dannerbam :rennfuchs');
assert.deepStrictEqual(events.at(-1), { type: 'clear', user: '42', login: 'rennfuchs' });
chat.handle(':tmi.twitch.tv CLEARCHAT #dannerbam');
assert.deepStrictEqual(events.at(-1), { type: 'clear', user: '', login: '' });
chat.ws = null;
chat.close();

// Demo-Chat: ein paar Startnachrichten, dann in Abständen
const demo = [];
const dc = new DemoChat((x) => demo.push(x));
dc.step(0); dc.step(100); dc.step(10000);
assert.strictEqual(demo.length, 6); // 4 Startnachrichten + 2 im Takt
assert.ok(demo[0].name && demo[0].parts[0].t);

console.log('OK – Twitch-Chat: Kanalnamen, IRC-Zeilen, Emotes (auch nach Emojis), /me, Abzeichen, Moderation, Demo');
