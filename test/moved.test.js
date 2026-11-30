// The move to the new address (public/js/moved.js), without a browser: a
// pretend page address, server answer and live connection, and a clock the
// test moves by hand. The real thing, in two browsers, is in test/e2e.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createMover, MOVES_BY_ITSELF, WAIT, goToNewAddress, newAddress, linkAccepted } from '../public/js/moved.js';

const OLD = 'https://be-there-gp50.onrender.com';
const NEW = 'https://bethere.gladspring.org';
const TOKEN = 'q3J-7_dVb0aXk2mN5pR8sT1uW4yZ6cE9fH0iK3lM7oQ';   // the shape of a real link secret

const flush = async () => { for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

function fakeClock() {
  let now = 0;
  let ids = 0;
  const timers = new Map();
  return {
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

// One page. `config` is what GET /api/config answers (or a function that
// makes the answer); `door` says what the connection to the new address does:
// 'open', 'error', 'close', 'silent' or 'throw'; `link` is how the page's own
// server answers when asked whether it still accepts the link: a status, or
// a function that makes the answer.
function page({ href = `${OLD}/visit#${TOKEN}`, config = { canonicalOrigin: NEW }, door = 'open', link = 200 } = {}) {
  const clock = fakeClock();
  const url = new URL(href);
  const went = [];
  const location = { origin: url.origin, protocol: url.protocol, host: url.host, pathname: url.pathname, search: url.search, hash: url.hash, replace: (to) => went.push(to) };
  const fetched = [];
  // Everything the page did that could be seen from outside it, in order.
  const did = [];
  const fetch = async (path, options) => {
    fetched.push([path, options]);
    did.push(`asked ${path}`);
    if (path !== '/api/config') {
      if (typeof link === 'function') return link(options);
      return { ok: link === 200, status: link, json: async () => ({}) };
    }
    if (typeof config === 'function') return config(options);
    return { ok: true, status: 200, json: async () => config };
  };
  const sockets = [];
  class Socket {
    constructor(address) {
      did.push(`opened ${address}`);
      if (door === 'throw') throw new Error('refused');
      Object.assign(this, { address, sent: [], closed: 0 });
      sockets.push(this);
      setImmediate(() => {
        if (door === 'open') this.onopen?.();
        if (door === 'error') { this.onerror?.(); this.onclose?.(); }
        if (door === 'close') this.onclose?.();
      });
    }
    send(data) { this.sent.push(data); }
    close() { this.closed += 1; setImmediate(() => this.onclose?.()); }
  }
  const mover = createMover({ fetch, WebSocket: Socket, location, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, AbortController });
  // Runs the hand-off and says how it came out: 'stayed' (it returned) or
  // 'left' (it is still waiting for the browser to leave the page). Unless
  // the test says otherwise, the page asks its own server about its link the
  // way the visitor page does.
  let outcome = 'left';
  let returned;
  const itsOwnServer = (token) => () => mover.linkAccepted('/api/visit', token);
  const run = async (kind, token, wait = 0, accepted = itsOwnServer(token)) => {
    mover.goToNewAddress(kind, token, accepted).then((value) => { outcome = 'stayed'; returned = value; }, () => { outcome = 'threw'; });
    await clock.advance(wait);
    await flush();
    return outcome;
  };
  return { clock, location, went, fetched, did, sockets, mover, run, get outcome() { return outcome; }, get returned() { return returned; } };
}

test('a visitor page at the old address goes to the new one, with its link after the #', async () => {
  const p = page();
  assert.equal(await p.run('visit', TOKEN), 'left', 'it never returns: the browser is leaving the page');
  assert.deepEqual(p.went, [`${NEW}/visit#${TOKEN}`]);
  // It first checked the door visits use at the new address, and sent nothing through it.
  assert.equal(p.sockets.length, 1);
  assert.equal(p.sockets[0].address, 'wss://bethere.gladspring.org/ws');
  assert.deepEqual(p.sockets[0].sent, []);
  assert.equal(p.sockets[0].closed, 1, 'and closed it again');
  // Before that it asked its own server, once, whether the link still works.
  assert.deepEqual(p.did, ['asked /api/config', 'asked /api/visit', 'opened wss://bethere.gladspring.org/ws']);
  assert.equal(p.clock.waiting, 0, 'no timer is left running');
  // Still waiting much later: it never carries on at the old address.
  await p.clock.advance(60_000);
  assert.deepEqual(p.went, [`${NEW}/visit#${TOKEN}`]);
});

test('the secret only ever travels after the #, and the rest of the address is kept', async () => {
  const forced = page({ href: `${OLD}/visit?relay=1#${TOKEN}` });
  await forced.run('visit', TOKEN);
  assert.deepEqual(forced.went, [`${NEW}/visit?relay=1#${TOKEN}`]);

  const organizer = page({ href: `${OLD}/organize#${TOKEN}` });
  await organizer.run('organize', TOKEN);
  assert.deepEqual(organizer.went, [`${NEW}/organize#${TOKEN}`]);

  // No link on this device: the page still moves, with nothing after it.
  for (const none of [undefined, '', null]) {
    const setup = page({ href: `${OLD}/setup` });
    await setup.run('setup', none);
    assert.deepEqual(setup.went, [`${NEW}/setup`]);
  }

  for (const p of [forced, organizer]) {
    const [before] = p.went[0].split('#');
    assert.doesNotMatch(before, new RegExp(TOKEN));
    // The one place the secret is sent is the page's own server, in the
    // header its requests always carry it in: never in an address.
    assert.doesNotMatch(JSON.stringify(p.fetched.map(([path]) => path)), new RegExp(TOKEN), 'the secret is in no address that is asked for');
    assert.deepEqual(p.fetched.filter(([, options]) => JSON.stringify(options).includes(TOKEN)).map(([path, options]) => [path, options.headers]), [['/api/visit', { Authorization: `Bearer ${TOKEN}` }]]);
    assert.doesNotMatch(p.sockets[0].address, new RegExp(TOKEN));
  }

  // Whatever the link held comes out the same when the new page reads it back
  // (it reads it with decodeURIComponent, as common.js does).
  for (const odd of ['a b', '100%', 'x#y', 'é/ü?&=', TOKEN]) {
    const p = page();
    await p.run('visit', odd);
    assert.equal(decodeURIComponent(new URL(p.went[0]).hash.slice(1)), odd);
  }
});

test('the home screen never moves by itself', async () => {
  assert.deepEqual(MOVES_BY_ITSELF, ['visit', 'organize', 'setup']);
  for (const kind of ['home', 'Home', 'home ', undefined, null, '', 'anything-else', ['visit']]) {
    const p = page({ href: `${OLD}/home#${TOKEN}` });
    assert.equal(await p.run(kind, TOKEN, 10_000), 'stayed', String(kind));
    assert.deepEqual(p.went, []);
    assert.deepEqual(p.sockets, [], 'it does not even look at the new address');
    assert.deepEqual(p.fetched, []);
  }
  // Nor does the home screen's own script load this file, or any page but these three.
  const read = (file) => fs.readFileSync(new URL(`../public/${file}`, import.meta.url), 'utf8');
  assert.doesNotMatch(read('js/home.js'), /moved\.js|goToNewAddress|newAddress|canonicalOrigin|location\.(replace|assign|href\s*=)/);
  assert.doesNotMatch(read('home.html'), /moved\.js/);
  assert.doesNotMatch(read('js/common.js'), /moved\.js|canonicalOrigin/);
  assert.doesNotMatch(read('js/peer.js'), /moved\.js|canonicalOrigin/);
  // The three that do move wait for the answer before they start anything.
  assert.match(read('js/visit.js'), /^goToNewAddress\('visit', token, \(\) => linkAccepted\('\/api\/visit', token\)\)\.then\(\(stayed\) => \(stayed === 'refused' \? refused\(\) : start\(\)\)\);$/m);
  assert.match(read('js/organize.js'), /^  await goToNewAddress\('organize', token, async \(\) => \{$/m);
  assert.match(read('js/setup.js'), /^const linksAt = goToNewAddress\('setup'\)\.then\(linkOrigin\);$/m);
  assert.match(read('js/setup.js'), /const linkBase = await linksAt;\s+const res = await api\('\/api\/homes'/, 'no home is created before the page knows where it is staying');
});

// ---------------------------------------------------------------------------
// A link that no longer works is never taken to the new address
// ---------------------------------------------------------------------------

test('a link its own server refuses stays where it is: nothing is opened at the new address', async () => {
  for (const status of [401, 404]) {
    const p = page({ link: status });
    assert.equal(await p.run('visit', TOKEN), 'stayed', String(status));
    assert.equal(p.returned, 'refused', `${status}: the page is told, so that it can say the link no longer works`);
    assert.deepEqual(p.went, [], `${status}: the stale link goes nowhere`);
    assert.deepEqual(p.sockets, [], `${status}: the new address is not so much as knocked at`);
    assert.deepEqual(p.did, ['asked /api/config', 'asked /api/visit']);
    assert.equal(p.clock.waiting, 0);
    // Much later, still nothing.
    await p.clock.advance(60_000);
    assert.deepEqual(p.went, []);
    assert.deepEqual(p.sockets, []);
  }
});

test('with no plain yes from its own server, a link stays, and the page starts as it always did', async () => {
  const noTelling = {
    'the server is in trouble (500)': 500,
    'the server is restarting (502)': 502,
    'too many requests (429)': 429,
    'some other refusal (403)': 403,
    'something that is not a yes (204)': 204,
    'the request fails': () => { throw new Error('offline'); },
    'the answer is nothing at all': () => null,
  };
  for (const [name, link] of Object.entries(noTelling)) {
    const p = page({ link });
    assert.equal(await p.run('visit', TOKEN), 'stayed', name);
    assert.equal(p.returned, undefined, `${name}: not “refused”: the page starts here as usual`);
    assert.deepEqual(p.went, [], name);
    assert.deepEqual(p.sockets, [], name);
    assert.equal(p.clock.waiting, 0, name);
  }

  // A server that never answers does not hold the page up for ever.
  let aborted = false;
  const p = page({ link: (options) => new Promise(() => { options.signal.addEventListener('abort', () => { aborted = true; }); }) });
  assert.equal(await p.run('visit', TOKEN, WAIT.link - 1), 'left', 'still waiting just before four seconds');
  await p.clock.advance(1);
  await flush();
  assert.equal(p.outcome, 'stayed');
  assert.equal(p.returned, undefined);
  assert.deepEqual(p.went, []);
  assert.deepEqual(p.sockets, []);
  assert.equal(aborted, true, 'the request is given up');
  assert.equal(WAIT.link, 4000);
  // The answer comes after all, too late: the page has started here and is not pulled away.
  await p.clock.advance(60_000);
  assert.deepEqual(p.went, []);

  // A page that has a link but no way to ask about it stays too…
  for (const accepted of [[], [undefined], [null], ['yes'], [true]]) {
    const q = page();
    q.mover.goToNewAddress('visit', TOKEN, ...accepted).then(() => { q.done = true; });
    await q.clock.advance(60_000);
    assert.equal(q.done, true, `stayed, given ${JSON.stringify(accepted)}`);
    assert.deepEqual(q.went, []);
    assert.deepEqual(q.sockets, []);
  }
  // …and so does one whose way of asking gives anything but true or false, or breaks.
  for (const answer of [null, undefined, 'yes', 1, {}, 200]) {
    const q = page();
    assert.equal(await q.run('visit', TOKEN, 0, async () => answer), 'stayed', String(answer));
    assert.equal(q.returned, undefined);
    assert.deepEqual(q.went, []);
    assert.deepEqual(q.sockets, []);
  }
  const broken = page();
  assert.equal(await broken.run('visit', TOKEN, 0, async () => { throw new Error('no'); }), 'stayed');
  assert.deepEqual(broken.went, []);
});

test('the link is asked about once, only when the page would otherwise move, and before anything is opened there', async () => {
  // Accepted: asked first, then the door, then the move.
  let asked = 0;
  const p = page();
  await p.run('organize', TOKEN, 0, async () => { asked += 1; p.did.push('asked about the link'); return true; });
  assert.equal(asked, 1);
  assert.deepEqual(p.did, ['asked /api/config', 'asked about the link', 'opened wss://bethere.gladspring.org/ws']);
  assert.deepEqual(p.went, [`${NEW}/visit#${TOKEN}`]);

  // No new address, already there, or the home screen: there is no move to decide, so nobody is asked.
  const never = async () => { asked += 1; return true; };
  asked = 0;
  for (const options of [{ config: { canonicalOrigin: null } }, { config: { iceServers: [] } }, { href: `${NEW}/visit#${TOKEN}` }]) {
    const q = page(options);
    assert.equal(await q.run('visit', TOKEN, 0, never), 'stayed');
    assert.equal(q.returned, undefined);
  }
  const homeScreen = page({ href: `${OLD}/home#${TOKEN}` });
  assert.equal(await homeScreen.run('home', TOKEN, 0, never), 'stayed');
  assert.equal(asked, 0);

  // A page with no link at all has nothing to ask about, and moves as before.
  for (const none of ['', undefined, null]) {
    const q = page({ href: `${OLD}/visit` });
    assert.equal(await q.run('visit', none, 0, never), 'left');
    assert.deepEqual(q.went, [`${NEW}/visit`]);
  }
  assert.equal(asked, 0);
});

test('asking about a link: the page’s own server only, with the secret in the header and nowhere else', async () => {
  const p = page();
  assert.equal(await p.mover.linkAccepted('/api/visit', TOKEN), true);
  assert.equal(p.fetched.length, 1);
  const [path, options] = p.fetched[0];
  assert.equal(path, '/api/visit', 'a plain path: the address the page is at, and no other');
  assert.deepEqual(options.headers, { Authorization: `Bearer ${TOKEN}` });
  assert.equal(options.cache, 'no-store');
  assert.equal(options.method, undefined, 'a plain GET');
  assert.equal(options.body, undefined);
  assert.equal(await page({ link: 401 }).mover.linkAccepted('/api/visit', TOKEN), false);
  assert.equal(await page({ link: 404 }).mover.linkAccepted('/api/organize', TOKEN), false);
  assert.equal(await page({ link: 503 }).mover.linkAccepted('/api/visit', TOKEN), null);

  // Never another site, whatever it is handed; and nothing to ask without a link.
  for (const [where, token] of [[`${NEW}/api/visit`, TOKEN], ['//bethere.gladspring.org/api/visit', TOKEN], ['api/visit', TOKEN], ['', TOKEN], [undefined, TOKEN], [{}, TOKEN], ['/api/visit', ''], ['/api/visit', undefined]]) {
    const q = page();
    assert.equal(await q.mover.linkAccepted(where, token), null, `${String(where)} with ${token ? 'a link' : 'no link'}`);
    assert.deepEqual(q.fetched, [], 'nothing was asked');
  }
});

test('the visitor and organizer pages ask their own server first, and say so when the link is refused', () => {
  const read = (file) => fs.readFileSync(new URL(`../public/${file}`, import.meta.url), 'utf8');
  const visit = read('js/visit.js');
  // The visitor page: nothing connects before the answer; refused, it shows what a refused link always showed.
  assert.equal(visit.match(/connect\(\{/g).length, 1);
  assert.match(visit, /function start\(\) \{[\s\S]*?link = connect\(\{[\s\S]*?onRejected: refused,\n\s+\}\);\n\}/, 'the live connection is made in start(), and nowhere else');
  assert.match(visit, /function refused\(\) \{\n\s+forgetToken\('visit'\);\n\s+endLocal\(\);\n\s+\$\('#title'\)\.textContent = 'This link no longer works';\n\s+\$\('#state'\)\.textContent = 'Ask the family for a new one\.';/);
  assert.equal(visit.match(/start\(\)/g).length, 2, 'defined, and called once: after the page knows where it is staying');
  // The organizer page asks once, and uses that one answer for both: the move, and filling the page.
  const organize = read('js/organize.js');
  assert.match(organize, /const first = token \? look\(\) : null;\n[\s\S]{0,400}await goToNewAddress\('organize', token, async \(\) => \{\n\s+const \{ res, err \} = await first;\n\s+if \(res\) return true;\n\s+return err\.status === 401 \|\| err\.status === 404 \? false : null;\n\s+\}\);/);
  assert.match(organize, /\n {4}show\(await first\);\n {4}if \(!refused\) looking = setInterval\(load, 15_000\);\n/);
  // A link the server refuses (401) is not asked about again: the look every 15 seconds stops, or never starts.
  assert.match(organize, /if \(err\.status === 401\) \{\n\s+refused = true;\n\s+clearInterval\(looking\);\n\s+\}\n\s+return;/);
  assert.equal(organize.match(/setInterval\(/g).length, 1, 'the one look by the clock');
  assert.equal(organize.match(/call\('\/api\/organize'\)/g).length, 1, 'one place asks for the home');
  assert.equal(organize.match(/\blook\(\)/g).length, 2, 'used when the page opens, and by the 15-second look');
  // Setup has no link, and does not ask.
  assert.doesNotMatch(read('js/setup.js'), /linkAccepted/);
  // The home screen takes no part in any of this.
  assert.doesNotMatch(read('js/home.js'), /linkAccepted/);
});

test('with no new address, or already there, the page stays and nothing is tried', async () => {
  const cases = {
    'an older server': { iceServers: [], dropInNoticeSeconds: 8 },
    'not switched on': { canonicalOrigin: null },
    'already at the new address': { canonicalOrigin: OLD },
  };
  for (const [name, config] of Object.entries(cases)) {
    const p = page({ config });
    assert.equal(await p.run('visit', TOKEN), 'stayed', name);
    assert.deepEqual(p.went, [], name);
    assert.deepEqual(p.sockets, [], name);
    assert.equal(p.clock.waiting, 0, name);
  }
  const there = page({ href: `${NEW}/visit#${TOKEN}` });
  assert.equal(await there.run('visit', TOKEN), 'stayed');
  assert.deepEqual(there.sockets, []);
  assert.equal(await there.mover.newAddress(), NEW);
});

test('if the new address does not answer, the page stays where it is', async () => {
  for (const door of ['error', 'close', 'throw']) {
    const p = page({ door });
    assert.equal(await p.run('visit', TOKEN), 'stayed', door);
    assert.deepEqual(p.went, [], door);
    assert.equal(p.clock.waiting, 0, door);
  }

  // A connection that neither opens nor fails: give up after four seconds.
  const p = page({ door: 'silent' });
  assert.equal(await p.run('visit', TOKEN, WAIT.door - 1), 'left', 'still waiting just before four seconds');
  assert.deepEqual(p.went, []);
  await p.clock.advance(1);
  await flush();
  assert.equal(p.outcome, 'stayed');
  assert.deepEqual(p.went, []);
  assert.equal(p.sockets[0].closed, 1, 'the half-made connection is closed');
  assert.deepEqual(p.sockets[0].sent, []);
  // It opens after all, too late: the page has carried on here and must not be pulled away.
  p.sockets[0].onopen?.();
  await p.clock.advance(60_000);
  assert.deepEqual(p.went, []);
  assert.equal(p.clock.waiting, 0);
  assert.equal(WAIT.door, 4000);
});

test('if the server cannot be asked, the page stays where it is', async () => {
  const bad = {
    'the request fails': () => { throw new Error('offline'); },
    'the server says no': () => ({ ok: false, status: 503, json: async () => ({ canonicalOrigin: NEW }) }),
    'the answer is not JSON': () => ({ ok: true, json: async () => { throw new SyntaxError('bad'); } }),
    'the answer is empty': () => ({ ok: true, json: async () => null }),
  };
  for (const [name, config] of Object.entries(bad)) {
    const p = page({ config });
    assert.equal(await p.run('visit', TOKEN), 'stayed', name);
    assert.deepEqual(p.went, [], name);
    assert.deepEqual(p.sockets, [], name);
    assert.equal(await p.mover.newAddress(), null, name);
    assert.equal(p.clock.waiting, 0, name);
  }

  // A server that never answers does not hold the page up for ever.
  let aborted = false;
  const p = page({ config: (options) => new Promise(() => { options.signal.addEventListener('abort', () => { aborted = true; }); }) });
  assert.equal(await p.run('visit', TOKEN, WAIT.config - 1), 'left');
  await p.clock.advance(1);
  await flush();
  assert.equal(p.outcome, 'stayed');
  assert.deepEqual(p.went, []);
  assert.deepEqual(p.sockets, []);
  assert.equal(aborted, true, 'the request is given up');
  assert.equal(await p.mover.newAddress(), null);
});

test('only a plain address is ever followed', async () => {
  const odd = [
    `${NEW}/`, `${NEW}/visit`, `${NEW}?x`, `${NEW}#x`, `${NEW}:443`, 'https://user@bethere.gladspring.org', 'HTTPS://bethere.gladspring.org',
    '//bethere.gladspring.org', 'bethere.gladspring.org', 'wss://bethere.gladspring.org', 'javascript:alert(1)', 'data:text/html,hello',
    '', ' ', 0, 1, true, {}, [NEW], { origin: NEW },
  ];
  for (const canonicalOrigin of odd) {
    const p = page({ config: { canonicalOrigin } });
    assert.equal(await p.run('visit', TOKEN), 'stayed', JSON.stringify(canonicalOrigin));
    assert.deepEqual(p.went, []);
    assert.deepEqual(p.sockets, []);
    assert.equal(await p.mover.newAddress(), null);
  }
  // Never from a page reached safely to an address that is not.
  const down = page({ config: { canonicalOrigin: 'http://bethere.gladspring.org' } });
  assert.equal(await down.run('visit', TOKEN), 'stayed');
  assert.deepEqual(down.sockets, []);
  assert.equal(await down.mover.newAddress(), null);
  // On a developer's machine, plain http to plain http is allowed (the e2e uses it).
  const local = page({ href: `http://localhost:3000/visit#${TOKEN}`, config: { canonicalOrigin: 'http://127.0.0.1:3000' } });
  assert.equal(await local.run('visit', TOKEN), 'left');
  assert.equal(local.sockets[0].address, 'ws://127.0.0.1:3000/ws');
  assert.deepEqual(local.went, [`http://127.0.0.1:3000/visit#${TOKEN}`]);
});

test('newAddress names the new address, asking the server once', async () => {
  const p = page({ door: 'error' });
  assert.equal(await p.run('organize', TOKEN), 'stayed');
  assert.equal(await p.mover.newAddress(), NEW);
  assert.equal(await p.mover.newAddress(), NEW);
  assert.equal(await p.mover.linkOrigin(), OLD);
  assert.deepEqual(p.fetched.map(([path]) => path), ['/api/config', '/api/visit'], 'the new address is asked for once');
  assert.equal(p.fetched[0][1].cache, 'no-store');

  const none = page({ config: { canonicalOrigin: null } });
  assert.equal(await none.mover.newAddress(), null);
});

// ---------------------------------------------------------------------------
// Where the links a page makes point
// ---------------------------------------------------------------------------

test('links are for the new address when the page is at it, or has just seen it answer', async () => {
  // At the new address already.
  const there = page({ href: `${NEW}/organize#${TOKEN}` });
  assert.equal(await there.run('organize', TOKEN), 'stayed');
  assert.equal(await there.mover.linkOrigin(), NEW);
  assert.deepEqual(there.sockets, [], 'nothing needed checking');
  // At the old address, and the new one answered: the page is on its way
  // there. (Its links would be for the new address, if it made any.)
  const leaving = page({ href: `${OLD}/setup` });
  assert.equal(await leaving.run('setup'), 'left');
  assert.equal(await leaving.mover.linkOrigin(), NEW);
});

test('links are for the page’s own address when the new one did not answer, or was never checked', async () => {
  // A setup link or an invitation is shown once. Made for an address that
  // is not answering, it would not open; the first address always does.
  for (const door of ['error', 'close', 'throw', 'silent']) {
    const p = page({ href: `${OLD}/setup`, door });
    assert.equal(await p.run('setup', undefined, WAIT.door), 'stayed', door);
    assert.equal(await p.mover.linkOrigin(), OLD, `${door}: the page stayed, and so do its links`);
    assert.equal(await p.mover.newAddress(), NEW, `${door}: though the server names a new address`);
  }
  // Stayed for another reason, without the new address being checked at all:
  // the link was refused, or its own server gave no clear answer.
  for (const link of [401, 500]) {
    const p = page({ href: `${OLD}/organize#${TOKEN}`, link });
    assert.equal(await p.run('organize', TOKEN), 'stayed');
    assert.deepEqual(p.sockets, []);
    assert.equal(await p.mover.linkOrigin(), OLD, String(link));
  }
  // Asked before the page has decided anything: its own address, and no check is started by asking.
  const early = page({ href: `${OLD}/organize#${TOKEN}` });
  assert.equal(await early.mover.linkOrigin(), OLD);
  assert.deepEqual(early.sockets, []);
  // No new address, or the server could not be asked.
  const none = page({ config: { canonicalOrigin: null } });
  assert.equal(await none.mover.linkOrigin(), OLD);
  const offline = page({ config: () => { throw new Error('offline'); } });
  assert.equal(await offline.mover.linkOrigin(), OLD);
  // An address that is not a plain one is never used for links either.
  const odd = page({ config: { canonicalOrigin: `${NEW}/elsewhere` } });
  assert.equal(await odd.mover.linkOrigin(), OLD);
});

test('the organizer and setup pages build every link from linkOrigin, and nothing else', () => {
  const read = (file) => fs.readFileSync(new URL(`../public/${file}`, import.meta.url), 'utf8');
  const organize = read('js/organize.js');
  assert.match(organize, /\n {2}linkBase = await linkOrigin\(\);\n/);
  assert.equal(organize.match(/linkBase = /g).length, 2, 'set where the page opens, and to the page’s own address until then');
  assert.match(organize, /^let linkBase = location\.origin;$/m);
  assert.deepEqual(organize.match(/`\$\{[^}]+\}\/(visit|home|organize)#/g), ['`${linkBase}/visit#', '`${linkBase}/home#', '`${linkBase}/organize#']);
  // The note about moving the home screen shows only where a link made here would move it.
  assert.match(organize, /if \(movedTo && linkBase === movedTo && \$\('#moved-note'\)\) \{/);
  const setup = read('js/setup.js');
  assert.deepEqual(setup.match(/`\$\{[^}]+\}\/(visit|home|organize)#/g), ['`${linkBase}/home#', '`${linkBase}/organize#']);
  assert.match(setup, /const linkBase = await linksAt;/);
  for (const [file, script] of [['organize.js', organize], ['setup.js', setup]]) assert.doesNotMatch(script, /canonicalOrigin|there \|\| location\.origin/, file);
});

test('without a browser at all, it does nothing and does not throw', async () => {
  // The page's own functions, with nothing passed in: no location here.
  let fetched = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { fetched += 1; throw new Error('no server here'); };
  try {
    assert.equal(await goToNewAddress('visit', TOKEN, async () => true), undefined);
    assert.equal(await newAddress(), null);
    assert.equal(await linkAccepted('/api/visit', TOKEN), null);
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.ok(fetched <= 2);
});

test('the file stands alone, so an older common.js can never stop a page', () => {
  const source = fs.readFileSync(new URL('../public/js/moved.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /^\s*import\s/m);
  assert.doesNotMatch(source, /\bimport\(/);
  // And it writes nothing down: no console, no storage.
  assert.doesNotMatch(source, /console\.|localStorage|sessionStorage|document\.cookie/);
});
