// The page's live connection to the server (connect() in public/js/common.js),
// without a browser: a pretend WebSocket, page and address, and a clock the
// test moves by hand. This is where two things are checked that cannot be
// seen on a developer's machine: what a page does when the server turns it
// away and the host's network has lost the close code (as Render's does), and
// how long it waits before it tries a dropped connection again.
// The real pages, with their close codes taken away, are in test/e2e.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as common from '../public/js/common.js';

const { connect, RETRY } = common;
const flush = async () => { for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

function fakeClock() {
  let now = 0;
  let ids = 0;
  const timers = new Map();
  return {
    get now() { return now; },
    setTimeout: (fn, ms) => { ids += 1; timers.set(ids, { at: now + ms, fn }); return ids; },
    clearTimeout: (id) => { timers.delete(id); },
    get waiting() { return timers.size; },
    async advance(ms) {
      const end = now + ms;
      await flush();
      for (;;) {
        const due = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        now = due[1].at;
        timers.delete(due[0]);
        due[1].fn();
        await flush();
      }
      now = end;
    },
  };
}

// One page with its connection. Each pretend WebSocket does only what the
// test tells it to: opens(), says(message), drops(code, reason). With
// `server`, every connection the page makes is dealt with that way as soon as
// it is made.
function page({ role = 'visitor', token = 'the-link-secret', href = 'https://bethere.gladspring.org/visit', server = null } = {}) {
  const clock = fakeClock();
  const sockets = [];
  class Socket {
    constructor(address) {
      Object.assign(this, { address, readyState: 0, sent: [], closeCalls: 0, madeAt: clock.now });
      sockets.push(this);
      if (server) setImmediate(() => server(this));
    }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() { this.closeCalls += 1; if (this.readyState < 2) this.readyState = 2; }
    opens() { this.readyState = 1; this.onopen?.(); }
    says(message) { this.onmessage?.({ data: typeof message === 'string' ? message : JSON.stringify(message) }); }
    // The connection is gone. 1005 is "no code": what a browser reports
    // when the host's network has dropped the server's own.
    drops(code = 1005, reason = '') { this.readyState = 3; this.onclose?.({ code, reason }); }
  }
  const listeners = [];
  const document = { visibilityState: 'visible', addEventListener: (type, fn) => listeners.push([type, fn]) };
  const url = new URL(href);
  const location = { protocol: url.protocol, host: url.host };
  const seen = { messages: [], states: [], rejected: [] };
  const link = connect({
    role,
    token,
    onMessage: (msg) => seen.messages.push(msg),
    onState: (state) => seen.states.push(state),
    onRejected: (code, reason) => seen.rejected.push([code, reason]),
    deps: { WebSocket: Socket, document, location, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout },
  });
  return {
    link, clock, sockets, seen, document,
    get socket() { return sockets.at(-1); },
    // The tablet wakes up, or goes to sleep.
    becomes(state) { document.visibilityState = state; for (const [type, fn] of listeners) if (type === 'visibilitychange') fn(); },
  };
}

test('it says who it is as soon as the connection opens, and passes messages on', () => {
  const p = page({ role: 'home', token: 'home-secret', href: 'https://be-there-gp50.onrender.com/home' });
  assert.equal(p.sockets.length, 1);
  assert.equal(p.socket.address, 'wss://be-there-gp50.onrender.com/ws');
  assert.deepEqual(p.socket.sent, [], 'nothing is sent before it is open');
  p.socket.opens();
  assert.deepEqual(Object.keys(p.socket.sent[0]).sort(), ['role', 'timeZone', 'token', 'type']);
  assert.deepEqual({ ...p.socket.sent[0], timeZone: '' }, { type: 'hello', role: 'home', token: 'home-secret', timeZone: '' });
  assert.deepEqual(p.seen.states, ['open']);
  p.socket.says({ type: 'state', home: { name: 'Mary’s home' } });
  assert.deepEqual(p.seen.messages, [{ type: 'state', home: { name: 'Mary’s home' } }]);
  p.link.send({ type: 'pause', paused: true });
  assert.deepEqual(p.socket.sent.at(-1), { type: 'pause', paused: true });
  // Over plain http (a developer's machine) it is plain ws.
  assert.equal(page({ href: 'http://localhost:3000/visit' }).socket.address, 'ws://localhost:3000/ws');
  // Something that is not a message is not passed on, and breaks nothing.
  const errors = console.error;
  console.error = () => {};
  try { p.socket.says('not json'); } finally { console.error = errors; }
  assert.equal(p.seen.messages.length, 1);
});

test('turned away by message, with the close code lost on the way (as on Render): it stops for good', async () => {
  const reasons = { 4001: 'bad link', 4002: 'home deleted', 4003: 'removed', 4004: 'replaced' };
  for (const [number, reason] of Object.entries(reasons)) {
    const code = Number(number);
    const p = page();
    p.socket.opens();
    p.socket.says({ type: 'rejected', code, reason });
    assert.deepEqual(p.seen.rejected, [[code, reason]], `${code}: the page is told at once, before any close`);
    assert.deepEqual(p.seen.states, ['open', 'closed'], `${code}: “closed” first and once, as with a close code`);
    assert.equal(p.socket.closeCalls, 1, `${code}: the page closes the connection itself`);
    assert.deepEqual(p.seen.messages, [], `${code}: the message is not handed to the page`);
    // The close arrives with no code. Nothing more happens, ever.
    p.socket.drops(1005);
    await p.clock.advance(10 * 60_000);
    assert.equal(p.sockets.length, 1, `${code}: it never connects again`);
    assert.deepEqual(p.seen.rejected, [[code, reason]]);
    assert.deepEqual(p.seen.states, ['open', 'closed']);
    assert.equal(p.clock.waiting, 0, `${code}: no timer is left running`);
    // …or arrives as an unclean close.
    const q = page();
    q.socket.opens();
    q.socket.says({ type: 'rejected', code, reason });
    q.socket.drops(1006);
    await q.clock.advance(60_000);
    assert.equal(q.sockets.length, 1);
    assert.equal(q.seen.rejected.length, 1);
  }
});

test('turned away by close code alone (a server from before the message): it stops, as it always did', async () => {
  for (const code of [4001, 4002, 4003, 4004]) {
    const p = page();
    p.socket.opens();
    p.socket.drops(code, 'bad link');
    assert.deepEqual(p.seen.states, ['open', 'closed']);
    assert.deepEqual(p.seen.rejected, [[code, 'bad link']]);
    await p.clock.advance(10 * 60_000);
    assert.equal(p.sockets.length, 1, `${code}: it never connects again`);
    assert.equal(p.clock.waiting, 0);
  }
});

test('when the message and the close code both arrive, the page is told once', async () => {
  const p = page({ role: 'home' });
  p.socket.opens();
  p.socket.says({ type: 'rejected', code: 4004, reason: 'replaced' });
  p.socket.drops(4004, 'replaced');
  // And should either come again, for whatever reason.
  p.socket.says({ type: 'rejected', code: 4004, reason: 'replaced' });
  p.socket.drops(4004, 'replaced');
  await p.clock.advance(60_000);
  assert.deepEqual(p.seen.rejected, [[4004, 'replaced']]);
  assert.deepEqual(p.seen.states, ['open', 'closed']);
  assert.equal(p.sockets.length, 1);
  // A message that comes after the refusal is not passed on either.
  p.socket.says({ type: 'state', home: {} });
  assert.deepEqual(p.seen.messages, []);
});

test('a page that was turned away stays that way when the tablet wakes', async () => {
  for (const turnAway of [(s) => s.says({ type: 'rejected', code: 4001, reason: 'bad link' }), (s) => s.drops(4001, 'bad link')]) {
    const p = page({ role: 'home' });
    p.socket.opens();
    turnAway(p.socket);
    p.socket.drops(1005);
    for (let i = 0; i < 3; i += 1) {
      p.becomes('hidden');
      await p.clock.advance(3_600_000);
      p.becomes('visible');
      await p.clock.advance(60_000);
    }
    assert.equal(p.sockets.length, 1, 'no new connection');
    assert.equal(p.seen.rejected.length, 1);
    // And it sends nothing more.
    p.link.send({ type: 'pause', paused: true });
    assert.deepEqual(p.socket.sent.map((m) => m.type), ['hello']);
  }
});

test('only 4001 to 4004 turn a page away; any other number is a dropped connection, tried again', async () => {
  for (const code of [4000, 4005, 1000, 1005, 1006, 1011, '4001', 4001.5, null, undefined]) {
    const p = page();
    p.socket.opens();
    p.socket.says({ type: 'rejected', code, reason: 'something new' });
    assert.deepEqual(p.seen.rejected, [], `${code}: not told it was turned away`);
    assert.deepEqual(p.seen.messages, [], `${code}: “rejected” is never handed to the page`);
    assert.equal(p.socket.closeCalls, 0);
    p.socket.drops(typeof code === 'number' ? code : 1005);
    assert.deepEqual(p.seen.rejected, []);
    await p.clock.advance(RETRY.first);
    assert.equal(p.sockets.length, 2, `${code}: tried again after a second`);
  }
});

// The times at which the page made each of its connections.
const madeAt = (p) => p.sockets.map((s) => s.madeAt);

test('a server that lets the page in and closes at once is tried after 1, 2, 4, 8, 15, 15… seconds', async () => {
  assert.deepEqual({ ...RETRY }, { first: 1000, longest: 15_000, proven: 5000 });
  // What Render showed for a refused link, before the server said “rejected”:
  // the connection opens, the hello goes out, and it is closed with no code.
  const p = page({ server: (socket) => { socket.opens(); socket.drops(1005); } });
  await p.clock.advance(60_000);
  assert.deepEqual(madeAt(p), [0, 1000, 3000, 7000, 15_000, 30_000, 45_000, 60_000]);
  assert.deepEqual(p.seen.rejected, []);
  // Each of them did open, and said hello: opening alone proves nothing.
  for (const s of p.sockets) assert.deepEqual(s.sent.map((m) => m.type), ['hello']);
  assert.deepEqual(p.seen.states.slice(0, 4), ['open', 'closed', 'open', 'closed']);
  // Ten minutes of this is 44 connections, where it used to be 600.
  await p.clock.advance(9 * 60_000);
  assert.equal(p.sockets.length, 44);
});

test('a server that cannot be reached at all is tried after 1, 2, 4, 8, 15, 15… seconds too', async () => {
  const p = page({ server: (socket) => socket.drops(1006) });
  await p.clock.advance(45_000);
  assert.deepEqual(madeAt(p), [0, 1000, 3000, 7000, 15_000, 30_000, 45_000]);
  assert.deepEqual(p.seen.states.filter((s) => s === 'open'), []);
});

test('the wait goes back to one second once the server has said something', async () => {
  const p = page({ role: 'home' });
  for (let i = 0; i < 6; i += 1) { p.socket.opens(); p.socket.drops(1005); await p.clock.advance(RETRY.longest); }
  // By now the wait is 15 seconds. This time the server answers.
  const before = p.sockets.length;
  p.socket.opens();
  p.socket.says({ type: 'state', home: {} });
  const droppedAt = p.clock.now;
  p.socket.drops(1006);
  await p.clock.advance(999);
  assert.equal(p.sockets.length, before, 'not before a second has passed');
  await p.clock.advance(1);
  assert.equal(p.sockets.length, before + 1, 'a connection that worked is tried again after one second');
  assert.equal(p.socket.madeAt, droppedAt + 1000);
  // And from there it doubles again: 2 seconds, then 4.
  p.socket.drops(1006);
  await p.clock.advance(1999);
  assert.equal(p.sockets.length, before + 1);
  await p.clock.advance(1);
  assert.equal(p.sockets.length, before + 2);
  p.socket.drops(1006);
  await p.clock.advance(4000);
  assert.equal(p.sockets.length, before + 3);
});

test('…or once a connection has stayed open for five seconds, and not a moment sooner', async () => {
  const p = page();
  for (let i = 0; i < 6; i += 1) { p.socket.opens(); p.socket.drops(1005); await p.clock.advance(RETRY.longest); }
  // Open for a millisecond under five seconds, with nothing said: not proved.
  let count = p.sockets.length;
  p.socket.opens();
  await p.clock.advance(RETRY.proven - 1);
  p.socket.drops(1006);
  await p.clock.advance(RETRY.longest - 1);
  assert.equal(p.sockets.length, count, 'still waiting the full 15 seconds');
  await p.clock.advance(1);
  assert.equal(p.sockets.length, count + 1);
  // Open for five seconds: proved, though the server said nothing.
  count = p.sockets.length;
  p.socket.opens();
  await p.clock.advance(RETRY.proven);
  p.socket.drops(1006);
  await p.clock.advance(RETRY.first);
  assert.equal(p.sockets.length, count + 1, 'tried again after one second');
  // A connection that closed before its five seconds were up proves nothing
  // later on: its clock stopped with it. (Here the first one's five seconds
  // would run out one second before the third connection is made.)
  p.socket.opens();
  p.socket.drops(1005);          // tried again in 2 seconds
  await p.clock.advance(2000);
  p.socket.opens();
  p.socket.drops(1005);          // …then in 4
  await p.clock.advance(4000);
  p.socket.opens();
  p.socket.drops(1005);          // …then in 8, not in 1
  count = p.sockets.length;
  await p.clock.advance(7999);
  assert.equal(p.sockets.length, count, 'the old five-second clocks did not reset the wait');
  await p.clock.advance(1);
  assert.equal(p.sockets.length, count + 1);
});

test('a “rejected” message does not count as the server having said something', async () => {
  const p = page({ server: (socket) => { socket.opens(); socket.says({ type: 'rejected', code: 4999, reason: 'something new' }); socket.drops(1005); } });
  await p.clock.advance(15_000);
  assert.deepEqual(madeAt(p), [0, 1000, 3000, 7000, 15_000]);
  assert.deepEqual(p.seen.messages, []);
});

test('when the tablet wakes, a closed connection is tried at once', async () => {
  const p = page({ role: 'home' });
  p.socket.opens();
  p.socket.says({ type: 'state', home: {} });
  // Awake with a working connection: nothing to do.
  p.becomes('hidden');
  p.becomes('visible');
  assert.equal(p.sockets.length, 1);
  // The connection is lost while the tablet sleeps, again and again.
  p.becomes('hidden');
  for (let i = 0; i < 5; i += 1) { p.socket.drops(1006); await p.clock.advance(RETRY.longest); }
  p.socket.drops(1006);
  const asleep = p.sockets.length;
  // It wakes seven seconds into a 15-second wait: at once, not at its end…
  await p.clock.advance(7000);
  assert.equal(p.sockets.length, asleep);
  p.becomes('visible');
  assert.equal(p.sockets.length, asleep + 1);
  assert.equal(p.socket.madeAt, p.clock.now);
  // …and the wait it gave up does not start another connection beside it.
  await p.clock.advance(60_000);
  assert.equal(p.sockets.length, asleep + 1);
  // Waking brings one try forward and proves nothing: if that try fails
  // too, the wait is still 15 seconds, not one.
  p.socket.drops(1006);
  await p.clock.advance(RETRY.longest - 1);
  assert.equal(p.sockets.length, asleep + 1);
  await p.clock.advance(1);
  assert.equal(p.sockets.length, asleep + 2);
  // A page that keeps being woken while the server lets it in and closes at
  // once makes one try for each waking, and never falls back to once a second.
  const woken = page({ server: (socket) => { socket.opens(); socket.drops(1005); } });
  await woken.clock.advance(60_000);
  const before = woken.sockets.length;
  for (let i = 0; i < 3; i += 1) { woken.becomes('hidden'); woken.becomes('visible'); await woken.clock.advance(0); }
  assert.equal(woken.sockets.length, before + 3);
  await woken.clock.advance(RETRY.longest - 1);
  assert.equal(woken.sockets.length, before + 3, 'and then waits the full 15 seconds again');
  await woken.clock.advance(1);
  assert.equal(woken.sockets.length, before + 4);
  // When the try that waking brought forward works, the wait is one second again.
  const q = page({ role: 'home' });
  for (let i = 0; i < 6; i += 1) { q.socket.drops(1006); await q.clock.advance(RETRY.longest); }
  q.socket.drops(1006);
  q.becomes('hidden');
  q.becomes('visible');
  q.socket.opens();
  q.socket.says({ type: 'state', home: {} });
  const count = q.sockets.length;
  q.socket.drops(1006);
  await q.clock.advance(RETRY.first);
  assert.equal(q.sockets.length, count + 1);
});

test('a connection still closing when the tablet wakes is left behind, and nothing it does afterwards counts', async () => {
  const p = page({ role: 'home' });
  const old = p.socket;
  old.opens();
  old.says({ type: 'state', home: {} });
  // The tablet wakes while its old connection is on its way out.
  p.becomes('hidden');
  old.readyState = 2;
  p.becomes('visible');
  assert.equal(p.sockets.length, 2, 'a new connection straight away');
  assert.deepEqual(p.seen.states, ['open', 'closed'], 'the page hears once that the old one has gone');
  const fresh = p.socket;
  fresh.opens();
  fresh.says({ type: 'state', home: {} });
  assert.deepEqual(p.seen.states, ['open', 'closed', 'open']);
  // The server, seeing this screen's new connection, turns the old one away
  // as "opened on another screen". That is this very page: it must not stop.
  old.says({ type: 'rejected', code: 4004, reason: 'replaced' });
  old.drops(4004, 'replaced');
  await p.clock.advance(60_000);
  assert.deepEqual(p.seen.rejected, [], 'the page is not told it was opened on another screen');
  assert.deepEqual(p.seen.states, ['open', 'closed', 'open'], 'and its working connection is not reported closed');
  assert.equal(p.sockets.length, 2, 'the old connection’s close starts no third one');
  // The page goes on using the new connection.
  p.link.send({ type: 'pause', paused: true });
  assert.deepEqual(fresh.sent.at(-1), { type: 'pause', paused: true });
  assert.equal(old.sent.length, 1);
});

test('close() ends it for good: nothing is tried again, and nothing more is sent', async () => {
  const p = page();
  p.socket.opens();
  p.socket.says({ type: 'status', view: {} });
  p.link.close();
  assert.equal(p.socket.closeCalls, 1);
  p.socket.drops(1000);
  assert.deepEqual(p.seen.states, ['open', 'closed']);
  p.link.send({ type: 'knock' });
  assert.deepEqual(p.socket.sent.map((m) => m.type), ['hello']);
  p.becomes('hidden');
  p.becomes('visible');
  await p.clock.advance(60_000);
  assert.equal(p.sockets.length, 1);
  assert.deepEqual(p.seen.rejected, []);
  // Closed while waiting to try again: the wait is given up too.
  const q = page();
  q.socket.drops(1006);
  q.link.close();
  await q.clock.advance(60_000);
  assert.equal(q.sockets.length, 1);
  assert.equal(q.clock.waiting, 0);
  // Closed by the page, and the server's refusal arrives all the same, as a
  // message or as a close code: the page had finished with it, and is not told.
  for (const turnAway of [(s) => s.says({ type: 'rejected', code: 4003, reason: 'removed' }), (s) => s.drops(4003, 'removed')]) {
    const r = page();
    r.socket.opens();
    r.link.close();
    turnAway(r.socket);
    r.socket.drops(1005);
    await r.clock.advance(60_000);
    assert.deepEqual(r.seen.rejected, [], 'not told of a refusal after it closed the connection itself');
    assert.equal(r.sockets.length, 1);
  }
});

test('what each page does when it is turned away: the words, and whether its link is forgotten', () => {
  const read = (file) => fs.readFileSync(new URL(`../public/js/${file}`, import.meta.url), 'utf8');
  // The home screen keeps its link when it was only opened on another screen
  // (4004), so that reloading it takes the home back. Any other refusal
  // means the link is dead: it is forgotten, and the card says so.
  const home = read('home.js');
  assert.match(home, /\n {4}onRejected: \(code\) => \{\n {6}if \(code !== 4004\) forgetToken\('home'\);\n {6}endLocal\(\);\n {6}if \(code === 4004\) showProblem\('Open on another screen', 'Be There was opened on another screen\. Reload this page to use it here instead\.'\);\n {6}else showProblem\('This link no longer works', 'Ask your family for the new home screen link\.'\);\n {4}\},\n/);
  assert.equal(home.match(/forgetToken\(/g).length, 1, 'the home screen forgets its link in that one place');
  assert.equal(home.match(/onRejected/g).length, 1);
  // The visitor's page always forgets a refused link, and says so.
  const visit = read('visit.js');
  assert.match(visit, /function refused\(\) \{\n {2}forgetToken\('visit'\);\n {2}endLocal\(\);\n {2}\$\('#title'\)\.textContent = 'This link no longer works';\n {2}\$\('#state'\)\.textContent = 'Ask the family for a new one\.';\n/);
  assert.match(visit, /\n {4}onRejected: refused,\n/);
  assert.equal(visit.match(/forgetToken\(/g).length, 1);
});

test('a page asks the server for its settings once, when it opens: never as a visit begins', async () => {
  // getConfig() asks once and keeps the answer; peer.js takes it from there
  // when a visit starts. So a page that has called it when it opened asks
  // for nothing at the moment of a visit (the host can see what is asked
  // for and when: a request then would be a record of the visit).
  const asked = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (address) => { asked.push(address); return { ok: true, json: async () => ({ iceServers: [{ urls: 'stun:stun.example.org:3478' }], dropInNoticeSeconds: 8 }) }; };
  try {
    const first = await common.getConfig();
    assert.deepEqual(asked, ['/api/config']);
    for (let i = 0; i < 3; i += 1) assert.equal(await common.getConfig(), first, 'the same answer, kept');
    assert.deepEqual(asked, ['/api/config'], 'asked once for the life of the page');
  } finally {
    globalThis.fetch = realFetch;
  }
  const read = (file) => fs.readFileSync(new URL(`../public/js/${file}`, import.meta.url), 'utf8');
  // The visitor's page asks when it starts, before it connects…
  assert.match(read('visit.js'), /\n {2}getConfig\(\);\n {2}link = connect\(\{\n {4}role: 'visitor',/);
  // …the home screen when it opens (it asks about captions with the same question)…
  const home = read('home.js');
  assert.match(home, /\(tries \? api\('\/api\/config'\) : getConfig\(\)\)\.then\(/);
  assert.match(home, /\n {2}learnCaptions\(\);\n/);
  // …and the video link takes the answer that is already there.
  assert.match(read('peer.js'), /export function startCall\(\{ [^{}]*\bconfig = getConfig\(\), deps = \{\} \}\) \{/);
  for (const [file, from, to] of [['visit.js', 'async function knock() {', 'function onMessage(msg) {'], ['home.js', '// ----- Someone knocks -----', '// ----- Messages from the server -----']]) {
    const duringVisits = read(file).slice(read(file).indexOf(from), read(file).indexOf(to));
    assert.ok(duringVisits.length > 1000, file);
    assert.doesNotMatch(duringVisits, /getConfig|api\(|fetch\(|import\(/, `${file}: nothing between a knock and the end of a visit asks the server for anything`);
  }
});

test('common.js still gives every page what it gave before', () => {
  // Pages that are already open, and any script a browser kept from before,
  // import these by name: none may go.
  for (const name of ['tokenFromLink', 'rememberedToken', 'forgetToken', '$', 'el', 'initials', 'api', 'getConfig', 'connect', 'getCamera', 'stopStream', 'makePeer', 'unlockSound', 'soundContext', 'chime', 'copyText']) {
    assert.equal(typeof common[name], 'function', name);
  }
  // connect() is called the way every page calls it, with no `deps`.
  const source = fs.readFileSync(new URL('../public/js/common.js', import.meta.url), 'utf8');
  assert.match(source, /export function connect\(\{ role, token, onMessage, onState, onRejected, deps = \{\} \}\) \{/);
  for (const file of ['home.js', 'visit.js']) {
    const script = fs.readFileSync(new URL(`../public/js/${file}`, import.meta.url), 'utf8');
    assert.match(script, /link = connect\(\{\n\s+role: '(home|visitor)',\n\s+token,\n\s+onMessage,\n\s+onState: /, file);
    assert.doesNotMatch(script, /case 'rejected'/, `${file}: the refusal is the connection’s business, not the page’s`);
  }
});
