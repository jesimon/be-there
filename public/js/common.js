// Shared by every page: the secret link, the live connection to the server,
// and a gentle chime. The video connection between the two devices is in
// peer.js; makePeer below is the earlier version, kept because a browser can
// still pair an older, cached page script with this file.

// Each link carries its secret after the #, which browsers never send to servers.
export function tokenFromLink() {
  return decodeURIComponent(location.hash.replace(/^#/, '').trim());
}

// The link's secret, remembered on this device so a bookmark or a link that
// lost its # part still works here. Forgotten when the server refuses it.
export function rememberedToken(kind) {
  const key = `bethere.${kind}`;
  const fromLink = tokenFromLink();
  try {
    if (fromLink) localStorage.setItem(key, fromLink);
    else {
      const saved = localStorage.getItem(key) || '';
      // Put it back in the address bar so a bookmark made now includes it.
      if (saved) history.replaceState(null, '', `${location.pathname}#${saved}`);
      return saved;
    }
  } catch { /* storage unavailable: use the link only */ }
  return fromLink;
}
export function forgetToken(kind) {
  try { localStorage.removeItem(`bethere.${kind}`); } catch { /* ignore */ }
}

export const $ = (sel, root = document) => root.querySelector(sel);

export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === false || v == null) continue;
    if (k === 'class') node.className = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) node.append(c);
  return node;
}

export function initials(name) {
  return String(name || '?').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('') || '?';
}

export async function api(pathname, { token, method = 'GET', body } = {}) {
  const res = await fetch(pathname, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `Something went wrong (${res.status}).`), { status: res.status });
  return data;
}

let configPromise;
export function getConfig() {
  configPromise ||= api('/api/config').catch(() => ({ iceServers: [{ urls: 'stun:stun.cloudflare.com:3478' }], dropInNoticeSeconds: 8 }));
  return configPromise;
}

// A connection to the server that reconnects by itself (Wi-Fi drops, tablets
// sleep). onMessage gets each message; onState gets 'open' or 'closed'.
//
// When the server turns this page away, we stop for good and call onRejected
// once: the link does not work or was replaced (4001), the home was deleted
// (4002), the visitor was removed (4003), or the home screen was opened on
// another screen (4004). The server says so twice: in a message,
// { type: 'rejected', code, reason }, and then as the close code. Either is
// enough. The message is the one that counts, because the host's network does
// not pass close codes on to a browser: there they arrive as 1005 or 1006,
// which look just like a dropped connection.
//
// A connection that drops is tried again after 1, 2, 4, 8 and then every 15
// seconds. The wait goes back to one second only when a connection has proved
// itself: the server said something on it, or it stayed open for 5 seconds.
// So a server that lets the page in and closes again at once is not asked
// every second for ever. A tablet that wakes up tries once straight away;
// that try does not shorten the wait either.
//
// `deps` lets test/connect.test.js run this without a browser.
export const RETRY = Object.freeze({ first: 1000, longest: 15_000, proven: 5000 });
const refusal = (code) => Number.isInteger(code) && code >= 4001 && code <= 4004;

export function connect({ role, token, onMessage, onState, onRejected, deps = {} }) {
  const Socket = deps.WebSocket || globalThis.WebSocket;
  const page = deps.document || globalThis.document;
  const here = deps.location || globalThis.location;
  const later = deps.setTimeout || ((fn, ms) => setTimeout(fn, ms));
  const cancel = deps.clearTimeout || ((id) => clearTimeout(id));
  let current = null;       // the connection in use: { socket, over, proven }
  let stopped = false;
  let delay = RETRY.first;
  let retry = null;

  // This connection is finished as far as the page goes. Said once for each,
  // and nothing it does after that counts: not a late message, and not its
  // close code.
  const finish = (link) => {
    if (!link || link.over) return;
    link.over = true;
    cancel(link.proven);
    link.socket.onopen = null;
    link.socket.onmessage = null;
    link.socket.onclose = null;
    onState?.('closed');
  };

  // The server has turned this page away: stop for good.
  const refused = (link, code, reason) => {
    finish(link);
    try { link.socket.close(); } catch { /* closed already */ }
    if (stopped) return;
    stopped = true;
    cancel(retry);
    onRejected?.(code, reason);
  };

  const open = () => {
    cancel(retry);
    if (stopped) return;
    // A connection that is still closing when the tablet wakes is left
    // behind. It must not be heard afterwards: its close would start yet
    // another connection beside the new one, and on a home screen each of
    // the two would then be turned away as "opened on another screen".
    if (current && !current.over) {
      const old = current;
      finish(old);
      try { old.socket.close(); } catch { /* closed already */ }
    }
    const socket = new Socket(`${here.protocol === 'https:' ? 'wss' : 'ws'}://${here.host}/ws`);
    const link = { socket, over: false, proven: null };
    current = link;
    socket.onopen = () => {
      socket.send(JSON.stringify({ type: 'hello', role, token, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }));
      // Still open in five seconds: a connection that works.
      link.proven = later(() => { delay = RETRY.first; }, RETRY.proven);
      onState?.('open');
    };
    socket.onmessage = (e) => {
      let msg;
      try { msg = JSON.parse(e.data); } catch (err) { console.error(err); return; }
      if (msg?.type === 'rejected') {
        // Turned away. This is for the connection, not for the page: it is
        // never handed on. (A number we do not know is left to the close
        // that follows it, which is tried again like any other.)
        if (refusal(msg.code)) refused(link, msg.code, typeof msg.reason === 'string' ? msg.reason : '');
        return;
      }
      // The server spoke: a connection that works.
      delay = RETRY.first;
      try { onMessage(msg); } catch (err) { console.error(err); }
    };
    socket.onclose = (e) => {
      finish(link);
      if (stopped) return;
      if (refusal(e?.code)) { refused(link, e.code, e.reason); return; }
      retry = later(open, delay);
      delay = Math.min(delay * 2, RETRY.longest);
    };
  };
  open();
  // A tablet that slept may hold a dead connection: when it wakes, reconnect
  // at once instead of waiting for the next retry. (Only that one try is
  // brought forward: how long to wait after it is left as it was, until a
  // connection has proved itself.) A page that was turned away stays as it is.
  page.addEventListener('visibilitychange', () => {
    if (stopped || page.visibilityState !== 'visible') return;
    // 2 and 3: closing, and closed.
    if (!current || current.over || current.socket.readyState >= 2) open();
  });
  return {
    send: (msg) => { if (current && !current.over && current.socket.readyState === 1) current.socket.send(JSON.stringify(msg)); },
    close: () => {
      stopped = true;
      cancel(retry);
      try { current?.socket.close(); } catch { /* closed already */ }
    },
  };
}

export async function getCamera() {
  return navigator.mediaDevices.getUserMedia({
    video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'user' },
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
}

export function stopStream(stream) {
  for (const t of stream?.getTracks() || []) t.stop();
}

// The video link between the two devices. The visitor makes the offer; the
// home screen answers. Messages pass through the server only to introduce them.
export async function makePeer({ stream, sendSignal, onRemote, onConnectionChange, offerer }) {
  const { iceServers } = await getConfig();
  const pc = new RTCPeerConnection({ iceServers });
  for (const track of stream.getTracks()) pc.addTrack(track, stream);
  const remote = new MediaStream();
  pc.ontrack = (e) => {
    for (const t of e.streams[0]?.getTracks() || [e.track]) if (!remote.getTracks().includes(t)) remote.addTrack(t);
    onRemote(remote);
  };
  pc.onicecandidate = (e) => { if (e.candidate) sendSignal({ candidate: e.candidate.toJSON() }); };
  pc.onconnectionstatechange = () => onConnectionChange?.(pc.connectionState);

  const pending = [];
  async function handleSignal(data) {
    if (!data) return;
    if (data.sdp) {
      await pc.setRemoteDescription(data.sdp);
      while (pending.length) await pc.addIceCandidate(pending.shift()).catch(() => {});
      if (data.sdp.type === 'offer') {
        await pc.setLocalDescription(await pc.createAnswer());
        sendSignal({ sdp: pc.localDescription.toJSON() });
      }
    } else if (data.candidate) {
      if (pc.remoteDescription) await pc.addIceCandidate(data.candidate).catch(() => {});
      else pending.push(data.candidate);
    }
  }
  if (offerer) {
    await pc.setLocalDescription(await pc.createOffer());
    sendSignal({ sdp: pc.localDescription.toJSON() });
  }
  return { pc, handleSignal, close: () => pc.close() };
}

// A soft two-note chime, so the person at home always hears that someone is
// coming. Browsers allow sound only after a first tap on the page.
let audioCtx;
export function unlockSound() {
  try {
    audioCtx ||= new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
  } catch { /* no sound available */ }
}
// The page's one AudioContext, the chime's, for anything else that needs to
// hear or make sound (live captions listen through it). Made if there is none
// yet, so call it from a tap where you can. Null when the browser has none.
export function soundContext() {
  unlockSound();
  return audioCtx || null;
}
export function chime() {
  if (!audioCtx) return;
  const now = audioCtx.currentTime;
  [[659.25, 0], [523.25, 0.35]].forEach(([freq, at]) => {
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = 'sine';
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.0001, now + at);
    gain.gain.exponentialRampToValueAtTime(0.35, now + at + 0.03);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + at + 0.9);
    osc.connect(gain).connect(audioCtx.destination);
    osc.start(now + at);
    osc.stop(now + at + 1);
  });
}

export async function copyText(text, button) {
  try {
    await navigator.clipboard.writeText(text);
    if (button) { const old = button.textContent; button.textContent = 'Copied'; setTimeout(() => { button.textContent = old; }, 1500); }
  } catch {
    window.prompt('Copy this link:', text);
  }
}
