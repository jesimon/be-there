// Be There has a new address. This is how a page that was opened at the old
// one goes there, taking its link with it.
//
// A browser treats the two addresses as different sites: what one remembers,
// the other does not know, and each asks for the camera by itself. So the
// server never redirects. The page itself moves, and only when all of this is
// true:
//   - the server names a new address (it only ever names the one fixed in
//     lib/address.js),
//   - this is not the home screen,
//   - the page's own server has just accepted the page's link, if it has one,
//   - the new address answers right now, at the very door visits use.
// The link's secret travels after the #, which is never sent to any server.
// Nothing is forgotten at the old address, which keeps working for ever.
//
// A link the server would refuse is never taken along. The device may
// remember a newer, working link at the new address; a stale one arriving
// there would take its place, and then be refused. It stays where it is,
// and the page says there that it no longer works.
//
// The home screen never moves by itself. On the new address the tablet asks
// for the camera and microphone once more, and that question must not come up
// unannounced in front of the person at home. It moves when a family member
// opens a new home screen link there, while they are with them.
//
// This file stands alone: it imports nothing, so a page can never be stopped
// by an older common.js that the browser has kept.

// The pages that go to the new address by themselves.
export const MOVES_BY_ITSELF = Object.freeze(['visit', 'organize', 'setup']);

// How long to wait, in milliseconds, before deciding to stay.
export const WAIT = { config: 4000, door: 4000, link: 4000 };

// A plain web address (scheme, host, port) and nothing else, or null.
function plainOrigin(value) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:') && url.origin === value ? value : null;
  } catch {
    return null;
  }
}

// `deps` lets test/moved.test.js run this without a browser.
export function createMover(deps = {}) {
  const get = (name) => deps[name] || globalThis[name];
  const later = (fn, ms) => (deps.setTimeout || globalThis.setTimeout)(fn, ms);
  const cancel = (id) => (deps.clearTimeout || globalThis.clearTimeout)(id);
  let asked = null;
  let answered = false;     // this page has seen the new address answer

  async function readNewAddress() {
    const here = get('location');
    const Stop = get('AbortController');
    const stop = Stop ? new Stop() : null;
    // A server that never answers must not hold the page up for ever.
    let timer;
    const tooLate = new Promise((resolve) => { timer = later(() => { stop?.abort(); resolve(null); }, WAIT.config); });
    const answer = (async () => {
      const res = await get('fetch')('/api/config', { cache: 'no-store', ...(stop ? { signal: stop.signal } : {}) });
      if (!res.ok) return null;
      const there = plainOrigin((await res.json())?.canonicalOrigin);
      // Never from a safe page to one that is not.
      if (there && here.protocol === 'https:' && !there.startsWith('https://')) return null;
      return there;
    })();
    try {
      return await Promise.race([answer, tooLate]);
    } finally {
      cancel(timer);
    }
  }

  // The new address, or null when there is none (or the server could not be
  // asked). Asked for once per page. Never rejects.
  function newAddress() {
    asked ||= readNewAddress().catch(() => null);
    return asked;
  }

  // Does this page's own server still accept this link? Asked of the address
  // the page is at and no other, with the secret as a Bearer token, as the
  // page's own requests carry it.
  //   true   it does (200)
  //   false  it does not: the link no longer works (401 or 404)
  //   null   no telling: no answer in time, or any other answer
  // Never rejects.
  async function linkAccepted(path, token) {
    if (!token || typeof path !== 'string' || !/^\/(?!\/)/.test(path)) return null;
    const Stop = get('AbortController');
    const stop = Stop ? new Stop() : null;
    let timer;
    const tooLate = new Promise((resolve) => { timer = later(() => { stop?.abort(); resolve(null); }, WAIT.link); });
    const answer = (async () => {
      const res = await get('fetch')(path, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store', ...(stop ? { signal: stop.signal } : {}) });
      if (res.status === 200) return true;
      return res.status === 401 || res.status === 404 ? false : null;
    })().catch(() => null);
    try {
      return await Promise.race([answer, tooLate]);
    } finally {
      cancel(timer);
    }
  }

  // Can visits work there? Open the same live connection every page uses,
  // wait for it to open, and close it again. Nothing is sent on it.
  function doorOpens(there) {
    return new Promise((resolve) => {
      let socket = null;
      let settled = false;
      let timer = null;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        cancel(timer);
        try { socket?.close(); } catch { /* already closed */ }
        resolve(ok);
      };
      timer = later(() => finish(false), WAIT.door);
      try {
        socket = new (get('WebSocket'))(`${there.replace(/^http/, 'ws')}/ws`);
        socket.onopen = () => finish(true);
        socket.onerror = () => finish(false);
        socket.onclose = () => finish(false);
      } catch {
        finish(false);
      }
    });
  }

  // Call once, when the page loads, before it connects to anything. `kind` is
  // the page ('visit', 'organize' or 'setup'); `token` is its link's secret,
  // if it has one. `accepted` is how to learn whether this page's own server
  // still accepts that link: a function that gives true, false or null (see
  // linkAccepted above). It is asked only when the page would otherwise move,
  // and before anything is opened at the new address.
  //
  // If the page is to move, this never returns: the browser is on its way.
  // Otherwise it returns and the page carries on where it is: 'refused' when
  // its own server has just refused the link (the page should say so), and
  // nothing in every other case. A link moves only on a plain yes: with no
  // answer, or no way to ask, the page stays. Never throws.
  async function goToNewAddress(kind, token, accepted) {
    try {
      if (!MOVES_BY_ITSELF.includes(kind)) return undefined;
      const here = get('location');
      const there = await newAddress();
      if (!there || there === here.origin) return undefined;
      if (token) {
        const answer = typeof accepted === 'function' ? await accepted() : null;
        if (answer === false) return 'refused';
        if (answer !== true) return undefined;
      }
      answered = await doorOpens(there);
      if (!answered) return undefined;
      here.replace(`${there}${here.pathname}${here.search}${token ? `#${encodeURIComponent(token)}` : ''}`);
      await new Promise(() => {});
    } catch { /* the new address is not ready: stay here */ }
    return undefined;
  }

  // Where the links made on this page (invitations, home screen and
  // organizer links) should point. The new address, when the page is at it or
  // has just seen it answer. Otherwise the address the page is at: a link is
  // shown once, and one made for an address that does not answer would not
  // open until it did, while the first address works for ever. A device that
  // opens such a link moves to the new address by itself later on.
  async function linkOrigin() {
    const here = get('location');
    const there = await newAddress();
    return there && (there === here.origin || answered) ? there : here.origin;
  }

  return { goToNewAddress, newAddress, linkAccepted, linkOrigin };
}

// The one for this page.
let page = null;
const mine = () => (page ||= createMover());
export const goToNewAddress = (kind, token, accepted) => mine().goToNewAddress(kind, token, accepted);
export const newAddress = () => mine().newAddress();
export const linkAccepted = (path, token) => mine().linkAccepted(path, token);
export const linkOrigin = () => mine().linkOrigin();
