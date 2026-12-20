'use strict';
// Sevens – internet multiplayer. Rooms + share links. `node server.js` or any Node host.
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto'), zlib = require('zlib');
const GRACE = +process.env.GRACE_MS || 30000, DEBOUNCE = +process.env.DEBOUNCE_MS || 1500; // 30s reconnect grace window
const JOIN_WAIT = +process.env.JOIN_WAIT_MS || 20000;
const INVALID_WAIT = +process.env.INVALID_WAIT_MS || 5000; // 5s wait when a round is invalidated (4 Kings)
const PORT = +process.env.PORT || 3000, MAX = 12, MAX_ROOMS = 80, H7 = 19; // card id = suit*13 + rank-1 ; 7♥ = 19
// On Render (which sets RENDER=true) the public https URL, proxy trust and client-IP header are detected,
// so a deploy needs no settings. Any of them can still be overridden with its own env var.
const ON_RENDER = process.env.RENDER === 'true';
const env = (k, fallback) => (process.env[k] != null && process.env[k] !== '' ? process.env[k] : fallback);
const PUBLIC_ORIGIN = String(env('PUBLIC_ORIGIN', ON_RENDER ? process.env.RENDER_EXTERNAL_URL || '' : '')).replace(/\/+$/, '');
const RK = ['', 'A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'], SY = ['♠', '♥', '♦', '♣'];
const ABC = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
// Hops of trusted reverse proxy in front of this process (0 = none: use the socket address).
// Needed behind a proxy/PaaS, or every visitor shares one rate-limit bucket.
const TRUST_PROXY = Math.max(0, parseInt(env('TRUST_PROXY', ON_RENDER ? '1' : '0'), 10) || 0);
// A header the edge in front of us sets to the visitor's address. Render sits behind Cloudflare,
// which overwrites CF-Connecting-IP on every request. Used only for rate limiting.
const CLIENT_IP_HEADER = String(env('CLIENT_IP_HEADER', ON_RENDER ? 'cf-connecting-ip' : '')).trim().toLowerCase();
// Behind a TLS-terminating proxy, send plain-http visitors to the https origin.
const FORCE_HTTPS = env('FORCE_HTTPS', PUBLIC_ORIGIN.startsWith('https://') && TRUST_PROXY ? '1' : '0') === '1' && PUBLIC_ORIGIN.startsWith('https://');
// A connected player with no playable card gets PASS_MS to press Pass before it happens for them.
const PASS_MS = +process.env.PASS_MS || 5000, AUTO_PASS_MS = 1200;
// When it's a disconnected player's turn, the table waits this long, then a bot makes just that move.
// They keep their seat; GRACE still decides when a bot takes over for good.
const TURN_WAIT = +process.env.TURN_WAIT_MS || 10000;
// requests per 10s: per seat (token) for game actions, and per address as a flood guard
const SEAT_MAX = 60, IP_FLOOD_MAX = 300;
const BODY_MAX = 2000, SSE_PER_TOKEN = 6, SSE_MAX_BUFFER = 256 * 1024, RATE_KEYS_MAX = 20000;
// One-tap phrases. Sent by index, so a "phrase" can never carry arbitrary text. index.html has the same list.
// The seven fixed quick phrases; the 8th is each player's own line, sent as {custom}.
const PHRASES = ['Is that all you’ve got? 😏', 'Hurry up, I’m aging 👴', 'Ouch, that stings 🐝', 'Bow to the master 👑', 'Kya baat hai! 🔥', 'Bas kar bhai 😂', 'Aaj toh gaya tu 😈'];
const PHRASE_GAP = 2000, MY_LINE_MAX = 26; // as long as the longest fixed phrase, so a bubble shows it whole
// Voice notes: short clips uploaded once, kept in memory per table, fetched by players only when they tap play.
const VOICE_MAX_BYTES = 160 * 1024, VOICE_MIN_MS = 500, VOICE_MAX_MS = 8500, VOICE_PER_TABLE = 15, VOICE_GAP = 3000, VOICE_PER_MIN = 10;
const VOICE_TTL = +env('VOICE_TTL_MS', 600000), VOICE_TOTAL_MAX = +env('VOICE_TOTAL_MAX', 32 * 1024 * 1024);
const VOICE_TYPES = ['audio/mp4', 'audio/webm', 'audio/ogg', 'audio/aac', 'audio/mpeg'];
let voiceTotal = 0, voiceSeq = 0;
// Live talk (walkie-talkie): phones post 250ms pieces of 8kHz G.711 mu-law audio; each piece goes straight out on the
// table's event streams and is kept, so a finished talk becomes a replayable clip for whoever didn't hear it live.
const LIVE_TALK = env('LIVE_TALK', '1') !== '0';
const TALK_RATE = 8000, TALK_MAX_MS = 15000, TALK_MAX_BYTES = TALK_RATE * 15.5, TALK_CHUNK_MAX = 4000, TALK_MAX_SEQ = 80;
const TALK_OPEN_MAX = 3, TALK_IDLE = 2500, TALK_END_WAIT = 1500, TALK_GAP = 1000, TALK_PER_MIN = 15;

// Link preview card (WhatsApp and the like). The picture's address carries its hash, so a new picture is never hidden by a cached one.
const OG_IMG = fs.readFileSync(path.join(__dirname, 'og.jpg'));
const OG_SRC = PUBLIC_ORIGIN && PUBLIC_ORIGIN + '/og.jpg?v=' + crypto.createHash('sha256').update(OG_IMG).digest('hex').slice(0, 8);
const PREVIEW_BOT = /WhatsApp\/|facebookexternalhit|Facebot|TelegramBot|Twitterbot|Slackbot|Discordbot|LinkedInBot/i;
// A known preview fetcher, or anything that neither names itself a browser nor navigates like one (iPhone apps fetch as "CFNetwork/…")
function wantsCard(req) {
  const ua = req.headers['user-agent'] || '';
  return PREVIEW_BOT.test(ua) || (!/^(Mozilla|Opera)\//.test(ua) && req.headers['sec-fetch-mode'] !== 'navigate');
}
// Which apps fetch previews and what they were given: each kind once, at most 60 a run, no addresses or table codes
const previewSeen = new Set();
function notePreview(req, what) {
  const line = what + ' <- ' + (String(req.headers['user-agent'] || '').replace(/[^\x20-\x7e]/g, '?').slice(0, 200) || '(no user agent)');
  if (previewSeen.size >= 60 || previewSeen.has(line)) return;
  previewSeen.add(line); console.log('[preview] ' + line);
}
const escAttr = s => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
function ogTags(code) {
  const tags = [['og:type', 'website'], ['og:site_name', 'Sevens'],
    ['og:title', 'Sevens' + (code ? ' · Table ' + code : '')],
    ['og:description', 'Tap to join. No app, no sign-up.']];
  if (PUBLIC_ORIGIN) tags.push(['og:url', PUBLIC_ORIGIN + '/' + (code ? '?r=' + code : '')], ['og:image', OG_SRC], ['og:image:secure_url', OG_SRC],
    ['og:image:type', 'image/jpeg'], ['og:image:width', '1200'], ['og:image:height', '630'], ['og:image:alt', 'Four sevens fanned out on a green card table']);
  return tags.map(([k, v]) => '<meta property="' + k + '" content="' + escAttr(v) + '">').join('\n') + '\n<meta name="twitter:card" content="summary_large_image">';
}
// Preview fetchers get this tiny page instead of the whole game
function previewPage(code) {
  return Buffer.from('<!doctype html>\n<html lang="en" prefix="og: https://ogp.me/ns#">\n<head>\n<meta charset="utf-8">\n<title>Sevens</title>\n' + ogTags(code) + '\n</head>\n<body>Sevens</body>\n</html>\n');
}
// index.html is immutable for the life of the process: compress once, serve with an ETag.
const INDEX_HTML = Buffer.from(fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8').replace('</title>', () => '</title>\n' + ogTags('')));
const INDEX_BR = zlib.brotliCompressSync(INDEX_HTML, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 } });
const INDEX_GZ = zlib.gzipSync(INDEX_HTML, { level: 9 });
const INDEX_ETAG = '"' + crypto.createHash('sha256').update(INDEX_HTML).digest('base64url').slice(0, 22) + '"';
// CSP: only the page's own inline <script> may run (pinned by hash), so injected markup can never execute.
// Styles stay 'unsafe-inline' because the client sets style="" attributes.
const SCRIPT_HASHES = [...INDEX_HTML.toString('utf8').matchAll(/<script>([\s\S]*?)<\/script>/g)]
  .map(m => "'sha256-" + crypto.createHash('sha256').update(m[1].replace(/\r\n?/g, '\n')).digest('base64') + "'");
const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(self), geolocation=(), payment=(), usb=()',
  'Content-Security-Policy': "default-src 'self'; script-src 'self' " + (SCRIPT_HASHES.length ? SCRIPT_HASHES.join(' ') : "'unsafe-inline'")
    + "; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
};
if (PUBLIC_ORIGIN.startsWith('https://')) SEC_HEADERS['Strict-Transport-Security'] = 'max-age=31536000';

const rooms = new Map(); // code -> table
const byToken = new Map(); // token -> { S, p }
const conns = new Map(); // token -> Set(res)
const rateMap = new Map(); // key -> { count, resetAt }

const cardName = id => RK[id % 13 + 1] + SY[id / 13 | 0];
const cardPts = id => (id % 13) + 1; // A=1, 2..10=2..10, J=11, Q=12, K=13
const handPts = hand => hand.reduce((sum, id) => sum + cardPts(id), 0);
const hasFourKings = hand => hand && hand.filter(id => id % 13 === 12).length === 4;
const active = p => !p.spectator && !p.done;
const hostId = S => { const h = S.players.find(p => p.on) || S.players[0]; return h ? h.id : null; };
const normRoom = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);

function clientIp(req) {
  if (CLIENT_IP_HEADER) {
    const v = String(req.headers[CLIENT_IP_HEADER] || '').trim();
    if (v && v.length <= 64) return logIpSource(CLIENT_IP_HEADER), v;
  }
  if (TRUST_PROXY) {
    const xf = String(req.headers['x-forwarded-for'] || '').split(',').map(x => x.trim()).filter(Boolean);
    if (xf.length) return logIpSource('x-forwarded-for'), xf[Math.max(0, xf.length - TRUST_PROXY)]; // the entry our own proxy appended
  }
  return req.socket.remoteAddress || 'local';
}
// Say once where client addresses come from, so a deploy can confirm rate limits are per visitor.
let ipSource = '';
function logIpSource(src) { if (ipSource) return; ipSource = src; console.log('Rate limits use the client address from the ' + src + ' header.'); }
// Fixed-window counter. Keys are client IPs (optionally prefixed per purpose).
function hit(key, max, windowMs) {
  const now = Date.now();
  let rec = rateMap.get(key);
  if (!rec || now > rec.resetAt) {
    if (!rec && rateMap.size >= RATE_KEYS_MAX) {
      for (const [k, r] of rateMap) if (now > r.resetAt) rateMap.delete(k);
      if (rateMap.size >= RATE_KEYS_MAX) return false; // under a key flood, fail closed instead of growing
    }
    rec = { count: 0, resetAt: now + windowMs };
    rateMap.set(key, rec);
  }
  return ++rec.count <= max;
}
const checkRate = (req, max = 80, windowMs = 10000) => hit(clientIp(req), max, windowMs);
// Behind a proxy with TRUST_PROXY unset, every visitor would share one rate-limit bucket: say so once.
let proxyWarned = false;
function warnIfProxied(req) {
  if (proxyWarned || TRUST_PROXY || CLIENT_IP_HEADER || !req.headers['x-forwarded-for']) return;
  proxyWarned = true;
  console.warn('Requests carry X-Forwarded-For but TRUST_PROXY is 0: all visitors share one rate limit. Set TRUST_PROXY=1 if this server is behind a reverse proxy.');
}
// Names and chat are shown to other players: drop control and bidi-override characters, collapse whitespace.
const clean = s => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim();
// Cards set aside so every hand is the same size: lowest rank first, one suit at a time
// (A♠ A♥ A♦ A♣, then 2♠ 2♥ …) until the deck divides evenly. At most 8 cards (11 players).
function removedFor(n) {
  const out = [];
  for (let i = 0, k = n > 0 ? 52 % n : 0; i < k; i++) out.push((i % 4) * 13 + (i / 4 | 0));
  return out;
}

function newCode() {
  let c;
  do c = Array.from({ length: 4 }, () => ABC[crypto.randomInt(ABC.length)]).join('');
  while (rooms.has(c));
  return c;
}
function makeRoom(code) {
  return { code, phase: 'lobby', round: 0, players: [], board: [null, null, null, null], turn: -1, log: [], last: -1, places: 0, started: false, nid: 1, timer: null, idle: null, chat: [], chatSeq: 0, alerts: [], endAlerted: false, invalidated: null, removed: [], history: [], joins: [], gone: [], voices: [], talks: new Map() };
}
function shareUrl(S) { return PUBLIC_ORIGIN ? PUBLIC_ORIGIN + '/?r=' + S.code : ''; }

function canPlayOnBoard(board, started, id) {
  if (!started) return id === H7;
  const s = id / 13 | 0, r = id % 13 + 1, b = board[s];
  return b ? (r === b[0] - 1 || r === b[1] + 1) : r === 7;
}
function canPlay(S, id) { return canPlayOnBoard(S.board, S.started, id); }
const legal = (S, p) => (p && p.hand ? p.hand.filter(id => canPlay(S, id)) : []);

function simPlayOnBoard(board, id) {
  const next = board.map(b => (b ? [b[0], b[1]] : null));
  const s = id / 13 | 0, r = id % 13 + 1;
  if (!next[s]) next[s] = [r, r];
  else if (r < next[s][0]) next[s][0] = r;
  else next[s][1] = r;
  return next;
}

// Checks whether a player's last 3 cards are guaranteed to finish in their next 3 turns/rounds
function canFinishInThree(S, hand) {
  if (!hand || hand.length !== 3) return false;
  const perms = [
    [0, 1, 2], [0, 2, 1],
    [1, 0, 2], [1, 2, 0],
    [2, 0, 1], [2, 1, 0]
  ];
  for (const [i, j, k] of perms) {
    const c1 = hand[i], c2 = hand[j], c3 = hand[k];
    if (!canPlayOnBoard(S.board, S.started, c1)) continue;
    const b1 = simPlayOnBoard(S.board, c1);
    if (!canPlayOnBoard(b1, true, c2)) continue;
    const b2 = simPlayOnBoard(b1, c2);
    if (canPlayOnBoard(b2, true, c3)) return true;
  }
  return false;
}

function findWaitingPlayer(S) {
  if (S.phase !== 'playing') return null;
  const cur = S.turn >= 0 ? S.players[S.turn] : null;
  if (cur && !cur.on && !cur.bot && cur.deadline > Date.now()) return cur;
  return S.players.find(q => active(q) && !q.on && !q.bot && q.deadline > Date.now()) || null;
}

// The part of the state every seat sees. Built and serialised once per push, not once per player.
function commonView(S) {
  const cur = S.turn >= 0 ? S.players[S.turn] : null;
  const wp = findWaitingPlayer(S);
  // on their own turn the table only waits TURN_WAIT for them, so count down to whichever comes first
  const until = wp ? (wp === cur ? Math.min(wp.deadline, awayDue(S, wp).at) : wp.deadline) : 0;
  const wait = wp ? { name: wp.name, left: Math.max(0, Math.ceil((until - Date.now()) / 1000)) } : null;
  const inv = S.phase === 'invalid' && S.invalidated
    ? { name: S.invalidated.name, canDeal: !!S.invalidated.canDeal, left: Math.max(0, Math.ceil((S.invalidated.until - Date.now()) / 1000)) }
    : null;
  return {
    v: S.ver || 0, // state version: a client drops any state older than one it already has
    phase: S.phase, round: S.round || 0, host: hostId(S), max: MAX, room: S.code, url: shareUrl(S),
    players: S.players.map(q => ({
      id: q.id, name: q.name, n: q.hand.length, on: q.on, bot: !!q.bot,
      place: q.place, spec: q.spectator,
      score: q.score || 0,
      roundPts: q.roundPts || 0,
      leftCards: S.phase === 'over' ? (q.leftCards || []) : []
    })),
    board: S.board, turn: cur ? cur.id : null, removed: S.removed || [], lt: LIVE_TALK ? 1 : 0,
    last: S.last, log: S.log.slice(-5),
    chat: S.chat.slice(-40), alerts: S.alerts, wait, invalid: inv,
    history: S.phase === 'final' ? S.history : undefined, // only needed for the end-of-game results
    joins: S.phase === 'final' ? S.joins : undefined // late joiners' starting points, counted in the final totals
  };
}
// The private part: never contains another player's cards.
function ownView(S, p) {
  const mine = S.phase === 'playing' && S.turn >= 0 && S.players[S.turn] === p;
  const l = mine ? legal(S, p) : [];
  // ms left before an automatic pass, when it's your turn and nothing can be played
  const pass = mine && !l.length && p.on && !p.bot ? Math.max(0, passDue(S, p).at - Date.now()) : 0;
  return { you: p.id, hand: p.hand, legal: l, pass, spec: p.spectator, place: p.place };
}
function view(S, p) { return { ...ownView(S, p), ...commonView(S) }; }

function sseWrite(res, payload) {
  try {
    // a client that stopped reading must not make the server buffer forever
    if (res.writableLength > SSE_MAX_BUFFER) { res.destroy(); return; }
    res.write(payload);
  } catch (e) {}
}

function push(S) {
  clearTimeout(S.timer);
  // Every push is a new version. An /api reply and the event stream travel separately, so a reply can reach the
  // phone after newer pushes; without this the client would step back to an old turn and wait forever.
  S.ver = (S.ver || 0) + 1;
  if (S.phase === 'playing' && S.players.length) {
    if (S.turn < 0 || S.turn >= S.players.length || !active(S.players[S.turn])) {
      advance(S);
    }
  }
  let common = '';
  for (const p of S.players) {
    const set = conns.get(p.t);
    if (!set || !set.size) continue;
    if (!common) common = JSON.stringify(commonView(S)).slice(1);
    const payload = 'data: ' + JSON.stringify(ownView(S, p)).slice(0, -1) + ',' + common + '\n\n';
    for (const res of set) sseWrite(res, payload);
  }
  if (S.phase === 'invalid' && S.invalidated && !S.invalidated.canDeal) {
    const delay = Math.max(50, S.invalidated.until - Date.now());
    S.timer = setTimeout(() => {
      if (S.phase === 'invalid' && S.invalidated) {
        S.invalidated.canDeal = true;
        addLog(S, 'Waiting complete — dealer can now start a new round');
        push(S);
      }
    }, delay);
    return;
  }
  if (S.phase !== 'playing' || !S.players.some(x => x.on)) return; // nobody connected: freeze the table
  const p = S.players[S.turn];
  if (!p) return;
  const l = legal(S, p);
  if (l.length && !p.on && !p.bot) {
    // a disconnected player's turn: wait TURN_WAIT for them, then a bot makes this one move
    const d = awayDue(S, p);
    S.timer = setTimeout(() => {
      if (S.phase !== 'playing' || S.players[S.turn] !== p || p.on || p.bot) return;
      const curLegal = legal(S, p);
      if (curLegal.length) play(S, p, botMove(S, p, curLegal));
    }, Math.max(0, d.at - Date.now()));
    return;
  }
  if (!l.length) {
    const d = passDue(S, p);
    S.timer = setTimeout(() => {
      if (S.phase !== 'playing' || S.players[S.turn] !== p) return;
      doPass(S, p);
    }, Math.max(0, d.at - Date.now()));
  } else if (!p.on && p.bot) {
    S.timer = setTimeout(() => {
      if (S.phase !== 'playing' || S.players[S.turn] !== p || p.on || !p.bot) return;
      const curLegal = legal(S, p);
      if (curLegal.length) play(S, p, botMove(S, p, curLegal));
    }, 1000);
  }
}

// How long the table waits on a disconnected player's turn: one deadline per turn (keyed like passDue).
function awayDue(S, p) {
  const seq = S.turnSeq || 0;
  if (!S.awayDue || S.awayDue.seq !== seq || S.awayDue.p !== p) S.awayDue = { seq, p, at: Date.now() + TURN_WAIT };
  return S.awayDue;
}

// The pass deadline for the current turn. A connected person gets PASS_MS to press Pass; bots pass quickly.
function passDue(S, p) {
  const seq = S.turnSeq || 0;
  if (!S.passDue || S.passDue.seq !== seq || S.passDue.p !== p) {
    S.passDue = { seq, p, at: Date.now() + (p.on && !p.bot ? PASS_MS : AUTO_PASS_MS) };
  }
  // someone who drops mid-countdown can no longer tap Pass: don't hold the table for the rest of PASS_MS
  if (!p.on || p.bot) S.passDue.at = Math.min(S.passDue.at, Date.now() + AUTO_PASS_MS);
  return S.passDue;
}
function doPass(S, p) {
  S.passDue = null;
  addLog(S, p.name + ' has no move and passes');
  recordPass(S, p);
  afterMove(S);
}

function addLog(S, t) { S.log.push(t); if (S.log.length > 30) S.log.shift(); }
// extra: the sender's player id (pid) for player messages, and a voice note's vid/dur
function addChat(S, name, text, sys, kind = '', extra) {
  S.chat.push({ id: ++S.chatSeq, name: name || '', text, sys: !!sys, kind, ...extra });
  if (S.chat.length > 80) S.chat.splice(0, S.chat.length - 80);
}

// ---- voice notes: an in-memory clip store per table, with a global byte budget ----
function dropClip(S, i) {
  const [c] = S.voices.splice(i, 1);
  if (c) voiceTotal -= c.buf.length;
}
function expireClips(S, now = Date.now()) {
  if (!S.voices) return;
  for (let i = S.voices.length - 1; i >= 0; i--) if (now - S.voices[i].at > VOICE_TTL) dropClip(S, i);
}
function sweepClips() {
  const now = Date.now();
  for (const S of rooms.values()) expireClips(S, now);
}
// make room for `bytes` more: the oldest clip anywhere goes first
function fitClipBudget(bytes) {
  while (voiceTotal + bytes > VOICE_TOTAL_MAX) {
    let oldS = null, oldAt = Infinity;
    for (const S of rooms.values()) if (S.voices && S.voices.length && S.voices[0].at < oldAt) { oldAt = S.voices[0].at; oldS = S; }
    if (!oldS) return;
    dropClip(oldS, 0);
  }
}
// the first bytes must match the declared container, so nothing else can be served back as audio
function clipMagicOk(type, b) {
  if (b.length < 12) return false;
  if (type === 'audio/webm') return b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3;
  if (type === 'audio/mp4') return b.toString('latin1', 4, 8) === 'ftyp';
  if (type === 'audio/ogg') return b.toString('latin1', 0, 4) === 'OggS';
  if (type === 'audio/aac') return b[0] === 0xff && (b[1] & 0xf6) === 0xf0;
  if (type === 'audio/mpeg') return b.toString('latin1', 0, 3) === 'ID3' || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0);
  return false;
}
function voiceUpload(req, res, u) {
  const rec = byToken.get(u.searchParams.get('t') || '');
  if (!rec) return json(res, 404, { err: 'Not joined' });
  const { S, p } = rec;
  const type = String(req.headers['content-type'] || '').toLowerCase().split(';')[0].trim();
  if (!VOICE_TYPES.includes(type)) return json(res, 415, { err: 'This recording format isn’t supported' });
  const ms = Math.round(+u.searchParams.get('d'));
  if (!(ms >= VOICE_MIN_MS && ms <= VOICE_MAX_MS)) return json(res, 400, { err: 'Voice notes are 0.5 to 8 seconds' });
  if (+req.headers['content-length'] > VOICE_MAX_BYTES) { res.setHeader('Connection', 'close'); return json(res, 413, { err: 'That voice note is too long' }); }
  const now = Date.now();
  if ((p.voiceAt && now - p.voiceAt < VOICE_GAP) || !hit('voice:' + p.t, VOICE_PER_MIN, 60000)) {
    res.setHeader('Retry-After', '3'); return json(res, 429, { err: 'Wait a moment before sending another voice note' });
  }
  p.voiceAt = now; // claimed at the start, so two uploads at once can't both slip through
  const parts = []; let size = 0, aborted = false;
  req.on('error', () => { aborted = true; });
  req.on('data', c => {
    if (aborted) return;
    size += c.length;
    if (size > VOICE_MAX_BYTES) { aborted = true; res.setHeader('Connection', 'close'); json(res, 413, { err: 'That voice note is too long' }); req.destroy(); return; }
    parts.push(c);
  });
  req.on('end', () => {
    if (aborted) return;
    const buf = Buffer.concat(parts);
    if (!clipMagicOk(type, buf)) return json(res, 415, { err: 'This recording format isn’t supported' });
    if (buf.length > VOICE_TOTAL_MAX) return json(res, 413, { err: 'That voice note is too long' });
    if (byToken.get(p.t) !== rec || rooms.get(S.code) !== S) return json(res, 404, { err: 'Not joined' });
    expireClips(S);
    while (S.voices.length >= VOICE_PER_TABLE) dropClip(S, 0);
    fitClipBudget(buf.length);
    const vid = (++voiceSeq).toString(36) + crypto.randomBytes(6).toString('hex');
    S.voices.push({ vid, buf, type, at: Date.now(), pid: p.id });
    voiceTotal += buf.length;
    addChat(S, p.name, '\u{1F3A4} voice note', false, 'voice', { pid: p.id, vid, dur: Math.round(ms / 100) / 10 });
    push(S);
    json(res, 200, { ok: true, vid });
  });
}
// ---- live talk ----
const ULAW = (() => { const t = new Int16Array(256); for (let i = 0; i < 256; i++) { const u = ~i & 255, e = (u >> 4) & 7, m = u & 15; let v = ((m << 3) + 132) << e; v -= 132; t[i] = u & 128 ? -v : v; } return t; })();
function wavFromUlaw(ul) { // 16-bit PCM, which every browser's <audio> plays
  const n = ul.length, b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0, 'latin1'); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8, 'latin1');
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(TALK_RATE, 24);
  b.writeUInt32LE(TALK_RATE * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36, 'latin1'); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(ULAW[ul[i]], 44 + i * 2);
  return b;
}
function talkSend(S, except, obj) {
  const line = 'event: talk\ndata: ' + JSON.stringify(obj) + '\n\n';
  for (const q of S.players) { if (q === except) continue; for (const r of conns.get(q.t) || []) sseWrite(r, line); }
}
// a talk is over: dropped when cancelled or too short, otherwise kept as a clip (a chat entry with a ▶)
function closeTalk(S, t) {
  if (t.closed) return;
  t.closed = true; clearTimeout(t.timer);
  if (S.talks && S.talks.get(t.id) === t) S.talks.delete(t.id);
  const parts = [];
  for (let i = 0; i <= t.maxSeq; i++) parts.push(t.chunks[i] || Buffer.alloc(t.chunkLen || 2000, 0xff)); // a lost piece: silence
  const ul = Buffer.concat(parts).subarray(0, TALK_MAX_BYTES), ms = ul.length / (TALK_RATE / 1000);
  const p = S.players.find(x => x.id === t.pid);
  if (t.cancel || ms < 500 || !p || rooms.get(S.code) !== S) { talkSend(S, null, { id: t.id, pid: t.pid, end: t.count, drop: 1 }); return; }
  const buf = wavFromUlaw(ul);
  expireClips(S);
  while (S.voices.length >= VOICE_PER_TABLE) dropClip(S, 0);
  fitClipBudget(buf.length);
  const vid = (++voiceSeq).toString(36) + crypto.randomBytes(6).toString('hex');
  S.voices.push({ vid, buf, type: 'audio/wav', at: Date.now(), pid: t.pid });
  voiceTotal += buf.length;
  talkSend(S, null, { id: t.id, pid: t.pid, end: t.count }); // before the chat entry, so listeners know they heard it
  addChat(S, p.name, '\u{1F3A4} live talk', false, 'voice', { pid: t.pid, vid, dur: Math.round(ms / 100) / 10, live: t.id });
  push(S);
}
function talkPost(req, res, u) {
  const rec = byToken.get(u.searchParams.get('t') || '');
  if (!rec) { req.resume(); return json(res, 404, { err: 'Not joined' }); }
  const { S, p } = rec;
  if (!LIVE_TALK) { req.resume(); return json(res, 403, { err: 'Live talk is off', off: true }); }
  const id = String(u.searchParams.get('id') || '');
  if (!/^[a-z0-9]{6,16}$/.test(id)) { req.resume(); return json(res, 400, { err: 'Bad talk' }); }
  if (!S.talks) S.talks = new Map();
  let tk = S.talks.get(id);
  if (tk && tk.pid !== p.id) { req.resume(); return json(res, 403, { err: 'Not your talk' }); }
  if (u.searchParams.has('end')) { // the talker let go: n pieces were sent
    req.resume();
    if (!tk) return json(res, 200, { ok: true });
    tk.cancel = u.searchParams.get('cancel') === '1';
    tk.endN = Math.max(0, Math.min(TALK_MAX_SEQ, Math.floor(+u.searchParams.get('end')) || 0));
    clearTimeout(tk.timer);
    if (tk.cancel || tk.count >= tk.endN) closeTalk(S, tk);
    else tk.timer = setTimeout(() => closeTalk(S, tk), TALK_END_WAIT); // pieces still on their way
    return json(res, 200, { ok: true });
  }
  const seq = Number(u.searchParams.get('s'));
  if (!Number.isInteger(seq) || seq < 0 || seq >= TALK_MAX_SEQ) { req.resume(); return json(res, 400, { err: 'Bad piece' }); }
  if (String(req.headers['content-type'] || '').toLowerCase().split(';')[0].trim() !== 'application/octet-stream') { req.resume(); return json(res, 415, { err: 'Expected audio bytes' }); }
  if (+req.headers['content-length'] > TALK_CHUNK_MAX) { res.setHeader('Connection', 'close'); req.resume(); return json(res, 413, { err: 'Too big' }); }
  if (!tk) { // a new talk
    const now = Date.now();
    for (const o of [...S.talks.values()]) if (o.pid === p.id) closeTalk(S, o); // one at a time per player
    if (S.talks.size >= TALK_OPEN_MAX) { req.resume(); return json(res, 409, { err: '3 people are talking. Wait a moment.', busy: true }); }
    if ((p.talkAt && now - p.talkAt < TALK_GAP) || !hit('talk:' + p.t, TALK_PER_MIN, 60000)) { req.resume(); res.setHeader('Retry-After', '2'); return json(res, 429, { err: 'Wait a moment before talking again' }); }
    p.talkAt = now;
    tk = { id, pid: p.id, chunks: [], count: 0, maxSeq: -1, bytes: 0, chunkLen: 0, at: now, closed: false, endN: null, timer: null };
    tk.timer = setTimeout(() => closeTalk(S, tk), TALK_IDLE);
    S.talks.set(id, tk);
  }
  const parts = []; let size = 0, aborted = false;
  req.on('error', () => { aborted = true; });
  req.on('data', c => { if (aborted) return; size += c.length; if (size > TALK_CHUNK_MAX) { aborted = true; res.setHeader('Connection', 'close'); json(res, 413, { err: 'Too big' }); req.destroy(); return; } parts.push(c); });
  req.on('end', () => {
    if (aborted) return;
    const buf = Buffer.concat(parts);
    if (tk.closed) return json(res, 410, { err: 'This talk has ended', ended: true });
    if (!buf.length) return json(res, 400, { err: 'Empty piece' });
    if (tk.chunks[seq]) return json(res, 200, { ok: true }); // a retry
    if (tk.bytes + buf.length > TALK_MAX_BYTES) { closeTalk(S, tk); return json(res, 413, { err: 'Live talk is 15 seconds at most', ended: true }); }
    tk.chunks[seq] = buf; tk.count++; tk.bytes += buf.length; tk.maxSeq = Math.max(tk.maxSeq, seq);
    if (!tk.chunkLen || seq === 0) tk.chunkLen = buf.length;
    talkSend(S, p, { id, pid: p.id, s: seq, a: buf.toString('base64') });
    clearTimeout(tk.timer);
    if (tk.endN != null && tk.count >= tk.endN) closeTalk(S, tk);
    else tk.timer = setTimeout(() => closeTalk(S, tk), tk.endN != null ? TALK_END_WAIT : TALK_IDLE);
    json(res, 200, { ok: true });
  });
}
function voiceGet(req, res, u, vid) {
  const rec = byToken.get(u.searchParams.get('t') || '');
  const S = rec && rec.S;
  if (S) expireClips(S);
  const c = S && S.voices.find(x => x.vid === vid);
  if (!c) { res.writeHead(404, { ...SEC_HEADERS, 'Cache-Control': 'no-store' }); return res.end(); }
  const head = { ...SEC_HEADERS, 'Content-Type': c.type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=600' };
  // Safari only plays media from servers that answer byte-range requests
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || '').trim());
  let body = c.buf;
  if (m && (m[1] || m[2])) {
    const len = c.buf.length;
    let a = m[1] ? +m[1] : Math.max(0, len - +m[2]), b = m[1] && m[2] ? Math.min(+m[2], len - 1) : len - 1;
    if (a >= len || a > b) { res.writeHead(416, { ...head, 'Content-Range': 'bytes */' + len }); return res.end(); }
    body = c.buf.subarray(a, b + 1);
    res.writeHead(206, { ...head, 'Content-Range': 'bytes ' + a + '-' + b + '/' + len, 'Content-Length': body.length });
  } else res.writeHead(200, { ...head, 'Content-Length': body.length });
  res.end(req.method === 'HEAD' ? undefined : body);
}
function notify(S, msg, kind = '') {
  addChat(S, '', msg, true, kind);
  // Keep a short list (not a single slot) so simultaneous alerts in one push aren't overwritten
  S.alerts.push({ id: S.chatSeq, msg });
  if (S.alerts.length > 5) S.alerts.shift();
}

// ============ Bot: Traps opponents with high-point cards (8..K) while shedding its own heavy cards ============
// Render's free tier gives 0.1 CPU. Its quota freezes the whole process once spent (about 10ms per 100ms), so a
// 50ms think stalls every table for ~100ms; there bots think in short bursts that fit inside one slice.
const BOT_MS = +env('BOT_MS', ON_RENDER ? 8 : 50);
const OWN = Array.from({ length: Math.max(16, MAX + 4) }, () => new Uint8Array(52)), TMP = [];
// Cards set aside for the current deal (not in anyone's hand). Set by botChoose/heurChoose; all bot code is synchronous.
const GONE = new Uint8Array(52);
function setGone(removed) { GONE.fill(0); if (removed) for (const c of removed) GONE[c] = 1; }
// Bot search runs on the event loop, so its total cost is capped: every table's bots together may
// spend at most BOT_SHARE_MS of each second thinking. Under load they think less instead of stalling players.
const BOT_SHARE_MS = +env('BOT_SHARE_MS', ON_RENDER ? 40 : 300);
let botWindow = 0, botSpent = 0;
function botBudget() {
  const now = Date.now();
  if (now - botWindow >= 1000) { botWindow = now; botSpent = 0; }
  return Math.max(2, Math.min(BOT_MS, BOT_SHARE_MS - botSpent));
}

function evalMove(id, own, lo, hi) {
  const s = (id / 13) | 0, r = id - s * 13 + 1, base = s * 13;
  let myAbovePts = 0, oppAbovePts = 0, myBelowPts = 0, oppBelowPts = 0;
  for (let rk = r + 1; rk <= 13; rk++) {
    if (own[base + rk - 1]) myAbovePts += rk;
    else oppAbovePts += rk;
  }
  for (let rk = 1; rk < r; rk++) {
    if (GONE[base + rk - 1]) continue; // set aside: nobody holds it
    if (own[base + rk - 1]) myBelowPts += rk;
    else oppBelowPts += rk;
  }

  let sc = 0;
  if (r === 7) {
    sc += 0.55 * (myAbovePts + myBelowPts) - 0.45 * oppAbovePts - 0.15 * oppBelowPts - 4;
    if (own[id - 1]) sc += 2.5;
    if (own[id + 1]) sc += 3.5;
  } else if (r > 7) {
    sc += r * 0.45 + 0.65 * myAbovePts - 0.55 * oppAbovePts;
    if (r < 13 && own[id + 1]) sc += 4;
    if (oppAbovePts === 0) sc += 6;
  } else {
    sc += r * 0.25 + 0.5 * myBelowPts - 0.18 * oppBelowPts + 1.5;
    if (r > 1 && own[id - 1]) sc += 3;
    if (oppBelowPts === 0) sc += 4;
  }
  return sc;
}

function heurPick(h, own, lo, hi, eps) {
  TMP.length = 0;
  for (let i = 0; i < h.length; i++) {
    const id = h[i], s = (id / 13) | 0, r = id - s * 13 + 1;
    if (lo[s] === 0 ? r === 7 : (r === lo[s] - 1 || r === hi[s] + 1)) TMP.push(id);
  }
  if (!TMP.length) return -1;
  if (TMP.length === 1) return TMP[0];
  if (eps && Math.random() < eps) return TMP[(Math.random() * TMP.length) | 0];
  let best = TMP[0], bs = -1e9;
  for (let i = 0; i < TMP.length; i++) {
    const id = TMP[i];
    const sc = evalMove(id, own, lo, hi) + Math.random() * 0.15;
    if (sc > bs) { bs = sc; best = id; }
  }
  return best;
}

function applyCard(lo, hi, id) {
  const s = (id / 13) | 0, r = id - s * 13 + 1;
  if (lo[s] === 0) lo[s] = hi[s] = r; else if (r < lo[s]) lo[s] = r; else hi[s] = r;
}

function scoreRolloutOutcome(hands, me) {
  const myPts = handPts(hands[me]);
  let oppTotal = 0, oppMax = 0, oppCount = 0;
  for (let i = 0; i < hands.length; i++) {
    if (i === me) continue;
    const pts = handPts(hands[i]);
    oppTotal += pts;
    if (pts > oppMax) oppMax = pts;
    oppCount++;
  }
  const avgOpp = oppCount ? oppTotal / oppCount : 0;
  if (myPts === 0) return 1.0 + 0.008 * avgOpp + 0.004 * oppMax;
  return Math.max(0.05, 0.65 + 0.006 * (avgOpp - myPts));
}

function rollout(hands, lo, hi, me, m0, eps) {
  const n = hands.length;
  if (!hands[me].length) return scoreRolloutOutcome(hands, me);
  let activeCount = 0;
  for (let i = 0; i < n; i++) {
    const h = hands[i];
    if (!OWN[i]) OWN[i] = new Uint8Array(52);
    const o = OWN[i];
    o.fill(0);
    for (let j = 0; j < h.length; j++) o[h[j]] = 1;
    if (h.length) activeCount++;
  }
  let idle = 0, turn = (me + 1) % n;
  for (let step = 0; step < 400; step++) {
    const h = hands[turn];
    if (h.length) {
      const id = heurPick(h, OWN[turn], lo, hi, turn === me ? 0 : eps);
      if (id < 0) {
        if (++idle >= activeCount) return scoreRolloutOutcome(hands, me);
      } else {
        idle = 0;
        const j = h.indexOf(id); h[j] = h[h.length - 1]; h.pop();
        OWN[turn][id] = 0; applyCard(lo, hi, id);
        if (!h.length) return scoreRolloutOutcome(hands, me);
      }
    }
    turn = turn + 1 === n ? 0 : turn + 1;
  }
  return scoreRolloutOutcome(hands, me);
}

function sampleHands(unseen, seats, me, myHand) {
  const n = seats.length, opp = [];
  for (let i = 0; i < n; i++) if (i !== me && seats[i].n > 0) opp.push(i);
  if (opp.reduce((a, i) => a + seats[i].n, 0) !== unseen.length) return null;
  const elig = {}; for (const c of unseen) elig[c] = opp.filter(i => !seats[i].void.has(c)).length;
  for (let attempt = 0; attempt < 25; attempt++) {
    const cap = opp.map(i => seats[i].n), out = seats.map(() => []), cards = unseen.slice();
    for (let i = cards.length - 1; i > 0; i--) { const j = (Math.random() * (i + 1)) | 0; [cards[i], cards[j]] = [cards[j], cards[i]]; }
    cards.sort((a, b) => elig[a] - elig[b]);
    let ok = true;
    for (const c of cards) {
      let tot = 0; for (let k = 0; k < opp.length; k++) if (cap[k] > 0 && !seats[opp[k]].void.has(c)) tot += cap[k];
      if (!tot) { ok = false; break; }
      let x = Math.random() * tot, pick = -1;
      for (let k = 0; k < opp.length; k++) if (cap[k] > 0 && !seats[opp[k]].void.has(c)) { x -= cap[k]; if (x < 0) { pick = k; break; } }
      out[opp[pick]].push(c); cap[pick]--;
    }
    if (ok) { out[me] = myHand.slice(); return out; }
  }
  return null;
}
function movesFor(hand, lo, hi) {
  return hand.filter(id => { const s = (id / 13) | 0, r = id - s * 13 + 1; return lo[s] === 0 ? r === 7 : (r === lo[s] - 1 || r === hi[s] + 1); });
}
function boardArrays(board) {
  const lo = new Int8Array(4), hi = new Int8Array(4);
  for (let s = 0; s < 4; s++) if (board[s]) { lo[s] = board[s][0]; hi[s] = board[s][1]; }
  return [lo, hi];
}
function botChoose(o) {
  const { hand, board, seats, me } = o, budget = o.budgetMs == null ? BOT_MS : o.budgetMs;
  const [lo, hi] = boardArrays(board), moves = movesFor(hand, lo, hi);
  if (moves.length <= 1) return moves[0];
  setGone(o.removed);
  const seen = Uint8Array.from(GONE); hand.forEach(id => { seen[id] = 1; });
  for (let s = 0; s < 4; s++) if (board[s]) for (let r = lo[s]; r <= hi[s]; r++) seen[s * 13 + r - 1] = 1;
  const unseen = []; for (let id = 0; id < 52; id++) if (!seen[id]) unseen.push(id);
  const m0 = seats.filter(x => x.n > 0).length, vals = new Float64Array(moves.length);
  let samples = 0; const t0 = Date.now();
  for (;;) {
    const base = sampleHands(unseen, seats, me, hand);
    if (!base) return heurChoose(hand, board, o.removed);
    for (let m = 0; m < moves.length; m++) {
      const hands = base.map(h => h.slice()), h = hands[me], l2 = lo.slice(), h2 = hi.slice();
      h.splice(h.indexOf(moves[m]), 1); applyCard(l2, h2, moves[m]);
      vals[m] += rollout(hands, l2, h2, me, m0, 0.08);
    }
    samples++;
    if (samples >= 4000 || (samples >= 10 && Date.now() - t0 >= budget)) break;
  }
  let bi = 0; for (let m = 1; m < moves.length; m++) if (vals[m] > vals[bi]) bi = m;
  return moves[bi];
}
function heurChoose(hand, board, removed) {
  setGone(removed);
  const [lo, hi] = boardArrays(board), own = new Uint8Array(52); hand.forEach(id => { own[id] = 1; });
  return heurPick(hand, own, lo, hi, 0);
}
function botMove(S, p, l) {
  if (l.length === 1) return l[0];
  try {
    const seats = S.players.map(q => ({ n: active(q) ? q.hand.length : 0, void: q.void || new Set() }));
    const t0 = Date.now();
    const id = botChoose({ hand: p.hand, board: S.board, seats, me: S.players.indexOf(p), removed: S.removed, budgetMs: botBudget() });
    botSpent += Date.now() - t0;
    return l.includes(id) ? id : l[crypto.randomInt(l.length)];
  } catch (e) { return l[crypto.randomInt(l.length)]; }
}
function recordPass(S, p) {
  if (!p.void) p.void = new Set();
  for (let id = 0; id < 52; id++) if (canPlay(S, id)) p.void.add(id);
}

// Case 2: Announces in chat when a player's last 3 cards are guaranteed to finish in the next 3 rounds/turns
function maybeLastThree(S) {
  if (S.phase !== 'playing') return;
  for (const p of S.players) {
    if (!active(p) || p.hand.length !== 3 || p.lastThreeAlerted) continue;
    if (canFinishInThree(S, p.hand)) {
      p.lastThreeAlerted = true;
      const msg = `⚡ Victory lap! ${p.name} goes out in 3 turns.`;
      notify(S, msg);
    }
  }
}

function advance(S) {
  S.turnSeq = (S.turnSeq || 0) + 1;
  const n = S.players.length;
  if (!n) { S.turn = -1; return; }
  const startIdx = S.turn >= 0 && S.turn < n ? S.turn : 0;
  for (let i = 1; i <= n; i++) {
    const j = (startIdx + i) % n;
    if (active(S.players[j])) { S.turn = j; return; }
  }
}

function finishRound(S, winner) {
  clearTimeout(S.timer);
  S.phase = 'over';
  S.turn = -1;
  const remaining = S.players.filter(q => !q.spectator && !q.done);
  remaining.sort((a, b) => handPts(a.hand) - handPts(b.hand) || a.hand.length - b.hand.length);
  for (const q of remaining) {
    q.done = true;
    q.place = ++S.places;
  }
  const summary = [];
  for (const q of S.players) {
    if (q.spectator) { q.roundPts = 0; q.leftCards = []; continue; }
    q.roundPts = handPts(q.hand);
    q.leftCards = q.hand.slice();
    q.score = (q.score || 0) + q.roundPts;
    if (q.roundPts > 0) summary.push(q.name + ' +' + q.roundPts + ' pts');
  }
  // every round's points, by player id and name, for the end-of-game results (kept even if a player leaves)
  const rows = S.players.filter(q => !q.spectator).map(q => ({ id: q.id, name: q.name, pts: q.roundPts, place: q.place }));
  // lowest total wins, so a round sat out must cost something: anyone who played an earlier round of this game and
  // missed this one (left, or back but only watching) is charged the round's highest score
  const top = Math.max(0, ...rows.map(r => r.pts)), names = new Map();
  for (const h of S.history) for (const r of h.rows) names.set(r.id, r.name);
  for (const q of S.players) if (names.has(q.id)) names.set(q.id, q.name);
  const away = [];
  for (const [id, name] of names) if (!rows.some(r => r.id === id)) { rows.push({ id, name, pts: top, place: 0, missed: true }); away.push(name); }
  S.history.push({ round: S.round, rows });
  const prefix = winner ? (winner.name + ' went out first! ') : 'Round ended (board locked). ';
  addLog(S, prefix + (summary.length ? summary.join(', ') : '0 pts added') + (away.length ? '. Away: ' + away.join(', ') + ' +' + top + ' pts each (the round’s highest)' : ''));
}

function afterMove(S) {
  if (S.phase === 'over') { push(S); return; }
  const left = S.players.filter(active);
  if (!left.length) {
    finishRound(S, null);
  } else {
    advance(S);
    if (S.players.filter(active).every(q => !legal(S, q).length)) {
      finishRound(S, null);
    } else {
      maybeLastThree(S);
    }
  }
  push(S);
}

function play(S, p, id) {
  const idx = p.hand.indexOf(id);
  if (idx < 0) return;
  p.hand.splice(idx, 1);
  const s = id / 13 | 0, r = id % 13 + 1, b = S.board[s];
  if (!b) S.board[s] = [r, r]; else if (r < b[0]) b[0] = r; else b[1] = r;
  S.started = true; S.last = id; addLog(S, p.name + ' played ' + cardName(id));
  if (!p.hand.length) {
    p.done = true;
    p.place = ++S.places;
    finishRound(S, p);
    push(S);
    return;
  }
  afterMove(S);
}

// A seated player is offline mid-round: say so after DEBOUNCE, and after GRACE a bot plays their cards
// (they can still come back). Used when a stream drops and when a deal includes someone briefly offline.
function startGrace(S, p) {
  clearTimeout(p.dtimer); clearTimeout(p.btimer);
  p.deadline = Date.now() + GRACE;
  p.dtimer = setTimeout(() => {
    if (p.on || p.left || p.bot) return;
    p.announced = true;
    notify(S, p.name + ' lost connection. Waiting ' + Math.round(GRACE / 1000) + 's for them to come back.', 'leave');
    push(S);
  }, DEBOUNCE);
  p.btimer = setTimeout(() => {
    if (p.on || !rooms.has(S.code)) return;
    p.bot = true; p.deadline = 0;
    notify(S, p.name + ' didn’t return in ' + Math.round(GRACE / 1000) + 's — a bot is playing their cards. They can still rejoin.', 'leave');
    push(S);
  }, GRACE);
}

// Lowest total wins, so someone joining after round 1 would start with an unfair lead at 0. On their first deal
// they start at 90% of the highest running total among the players already seated (rounded up).
const JOIN_SHARE = 0.9;
function gameTotals(S) {
  const t = new Map();
  for (const h of S.history) for (const r of h.rows) t.set(r.id, (t.get(r.id) || 0) + (r.pts || 0));
  for (const j of S.joins) t.set(j.id, (t.get(j.id) || 0) + j.pts);
  return t;
}
function applyJoinPoints(S) {
  if (!S.history.length) return;
  const totals = gameTotals(S);
  const played = new Set(S.history.flatMap(h => h.rows.map(r => r.id)));
  const fresh = S.players.filter(p => !played.has(p.id) && !S.joins.some(j => j.id === p.id));
  if (!fresh.length) return;
  const max = Math.max(0, ...S.players.filter(p => played.has(p.id)).map(p => totals.get(p.id) || 0));
  for (const p of fresh) {
    const pts = Math.ceil(JOIN_SHARE * max);
    S.joins.push({ id: p.id, name: p.name, round: S.round, pts });
    p.score = (p.score || 0) + pts;
    if (pts) notify(S, p.name + ' joins with ' + pts + ' pts (90% of the table’s highest, ' + max + ').', 'join');
  }
}

function start(S) {
  // Phones drop their connection whenever the screen locks, so someone briefly offline at the deal is
  // still dealt in (with the usual reconnect grace). Only players who left, or never connected, are removed.
  for (const p of [...S.players]) if (!p.on && (p.left || !p.joinedOnce)) forgetPlayer(S, p);
  const n = S.players.length;
  if (n < 2) { push(S); return { err: 'At least 2 connected players are needed' }; }
  let deck;
  if (Array.isArray(S.forceDeck) && S.forceDeck.length === 52) {
    deck = S.forceDeck.slice();
    S.forceDeck = null;
  } else {
    deck = [...Array(52).keys()];
    for (let i = 51; i > 0; i--) { const j = crypto.randomInt(i + 1); [deck[i], deck[j]] = [deck[j], deck[i]]; }
  }
  S.players.forEach(p => {
    p.hand = []; p.done = false; p.place = 0; p.spectator = false;
    p.bot = false; p.left = false; p.deadline = 0; p.void = new Set();
    p.score = p.score || 0; p.roundPts = 0; p.leftCards = [];
    p.lastThreeAlerted = false;
  });
  // Equal hands: when 52 doesn't divide by the player count, the lowest cards are set aside.
  S.removed = removedFor(n);
  if (S.removed.length) { const gone = new Set(S.removed); deck = deck.filter(c => !gone.has(c)); }
  const each = deck.length / n;
  deck.forEach((c, i) => S.players[i % n].hand.push(c));
  S.players.forEach(p => p.hand.sort((a, b) => a - b));
  S.board = [null, null, null, null]; S.started = false; S.places = 0; S.last = -1; S.log = [];
  S.alerts = []; S.endAlerted = false; S.invalidated = null; S.passDue = null;

  // Case 1: Check if any player was assigned all 4 Kings (4 K's)
  const fourKHolder = S.players.find(p => hasFourKings(p.hand));
  if (fourKHolder) {
    const waitMs = S.invalidWaitMs != null ? S.invalidWaitMs : INVALID_WAIT;
    S.phase = 'invalid';
    S.turn = -1;
    S.invalidated = { name: fourKHolder.name, canDeal: false, until: Date.now() + waitMs };
    const msg = `👑 Royal overload! ${fourKHolder.name} was dealt all 4 Kings — round invalidated! Waiting 5s for the dealer to start a new round.`;
    addLog(S, msg);
    notify(S, msg, 'leave');
    push(S);
    return {};
  }

  S.round = (S.round || 0) + 1;
  S.turn = S.players.findIndex(p => p.hand.includes(H7)); S.phase = 'playing';
  addLog(S, 'Round ' + S.round + ' dealt: ' + each + ' cards each. ' + S.players[S.turn].name + ' holds the 7♥ and starts');
  applyJoinPoints(S);
  for (const p of S.players) if (!p.on) startGrace(S, p); // dealt in while briefly offline
  maybeLastThree(S);
  push(S); return {};
}

// Safely removes a player from S.players while preserving S.turn index integrity!
function forgetPlayer(S, p) {
  clearTimeout(p.dtimer); clearTimeout(p.btimer);
  // someone with rounds in this game: remembered, so coming back from the same browser keeps their standing
  if (p.cid && S.gone && S.history.some(h => h.rows.some(r => r.id === p.id)) && !S.gone.some(g => g.id === p.id)) S.gone.push({ id: p.id, cid: p.cid });
  const curTurnP = S.turn >= 0 && S.turn < S.players.length ? S.players[S.turn] : null;
  const oldIdx = S.players.indexOf(p);
  S.players = S.players.filter(x => x !== p);
  if (S.phase === 'playing' && S.players.length) {
    if (curTurnP && curTurnP !== p) {
      S.turn = S.players.indexOf(curTurnP);
    } else if (oldIdx >= 0) {
      S.turn = (oldIdx - 1 + S.players.length) % S.players.length;
      advance(S);
    }
  }
  byToken.delete(p.t);
  for (const res of conns.get(p.t) || []) try { res.end(); } catch (e) {}
  conns.delete(p.t);
}

function dropRoom(S) {
  clearTimeout(S.timer); clearTimeout(S.idle);
  if (S.talks) { for (const t of S.talks.values()) { t.closed = true; clearTimeout(t.timer); } S.talks.clear(); }
  for (const p of [...S.players]) forgetPlayer(S, p);
  while (S.voices && S.voices.length) dropClip(S, 0);
  rooms.delete(S.code);
}

function scheduleIdle(S) {
  clearTimeout(S.idle);
  if (S.players.some(x => x.on)) return;
  if (!S.players.length || S.players.every(x => x.left || !x.joinedOnce)) {
    if (S.players.every(x => x.left) || !S.players.length) {
      dropRoom(S);
      return;
    }
  }
  S.idle = setTimeout(() => { if (!S.players.some(x => x.on)) dropRoom(S); }, GRACE);
}

// What the joining client should draw straight away: the table as it will look once their stream connects.
function joinedState(S, p) {
  const st = view(S, p);
  const me = st.players.find(q => q.id === p.id);
  if (me) me.on = true;
  if (!S.players.some(x => x.on)) st.host = p.id;
  return st;
}
function join(b, ip) {
  const want = normRoom(b.room);
  const rec = b.t ? byToken.get(String(b.t)) : null;
  if (rec && (!want || rec.S.code === want)) return { t: rec.p.t, room: rec.S.code, name: rec.p.name };
  let S;
  if (want) {
    S = rooms.get(want);
    if (!S) return { err: 'No table with that code. Check the link, or leave the code blank to start a new table.' };
  } else {
    if (rooms.size >= MAX_ROOMS) return { err: 'Too many tables right now. Try again in a minute.' };
    // one client must not be able to occupy every table slot
    if (ip && !hit('new:' + ip, 30, 60000)) return { err: 'You are opening tables too quickly. Try again in a minute.' };
    S = makeRoom(newCode());
    rooms.set(S.code, S);
  }
  const rawName = clean(b.name).slice(0, 14).trim();
  const base = rawName || 'Player';
  const root = base.replace(/\s+\d+$/, '').trim() || 'Player';
  const baseKey = root.toLowerCase();
  const cid = String(b.cid || '').trim().slice(0, 40);

  // Reclaim an existing seat rather than adding "Name 2". `cid` identifies the browser, so a seat with the
  // same cid is this person's even if it still looks connected (another tab, or a stream the proxy hasn't
  // closed yet). Without a cid match, only a disconnected seat with the same name is reclaimed.
  const nameKey = rawName.toLowerCase();
  const sameName = x => !rawName || x.name.toLowerCase() === nameKey || x.baseName === baseKey;
  let ex = cid ? S.players.find(x => x.cid === cid && sameName(x)) || null : null;
  if (!ex && rawName) ex = S.players.find(x => !x.on && x.name.toLowerCase() === nameKey) || null;
  if (!ex && rawName && S.players.some(x => x.on && x.name.toLowerCase() === nameKey)) {
    const sameBaseOffline = S.players.filter(x => !x.on && x.baseName === nameKey);
    if (sameBaseOffline.length === 1) ex = sameBaseOffline[0];
  }

  if (ex) {
    clearTimeout(ex.dtimer); clearTimeout(ex.btimer);
    const oldT = ex.t;
    byToken.delete(oldT);
    // the page that held this seat must stop instead of trying to win it back
    for (const r of conns.get(oldT) || []) try { r.end('event: replaced\ndata: {}\n\n'); } catch (e) {}
    conns.delete(oldT);
    ex.t = crypto.randomBytes(16).toString('hex');
    if (cid) ex.cid = cid;
    ex.left = false;
    ex.bot = false;
    ex.deadline = 0;
    ex.rejoining = true;
    byToken.set(ex.t, { S, p: ex });
    ex.dtimer = setTimeout(() => {
      if (!ex.on && rooms.get(S.code) === S && S.phase === 'playing') {
        ex.bot = true; ex.deadline = 0; push(S);
      }
    }, JOIN_WAIT);
    return { t: ex.t, room: S.code, name: ex.name, state: joinedState(S, ex) };
  }
  if (S.players.length >= MAX) return { err: 'The table is full (' + MAX + ' players)' };
  let nm = base, k = 2;
  const rootPrefix = root.slice(0, 11).trim();
  while (S.players.some(x => x.name.toLowerCase() === nm.toLowerCase())) nm = rootPrefix + ' ' + k++;
  // back from the same browser after being dropped: same id, so the rounds they missed stay theirs and they aren't new
  const gi = cid && S.gone ? S.gone.findIndex(g => g.cid === cid && !S.players.some(x => x.id === g.id)) : -1;
  const pid = gi >= 0 ? S.gone.splice(gi, 1)[0].id : S.nid++;
  const p = { id: pid, t: crypto.randomBytes(16).toString('hex'), cid, baseName: baseKey, name: nm, hand: [], on: false, done: false, place: 0, score: 0, roundPts: 0, leftCards: [], spectator: S.phase === 'playing', joinedOnce: false };
  S.players.push(p);
  byToken.set(p.t, { S, p });
  p.dtimer = setTimeout(() => {
    if (!p.on && rooms.get(S.code) === S && (S.phase !== 'playing' || p.spectator)) {
      forgetPlayer(S, p);
      if (S.players.length) push(S);
      scheduleIdle(S);
    }
  }, JOIN_WAIT);
  scheduleIdle(S);
  push(S);
  return { t: p.t, room: S.code, name: p.name, state: joinedState(S, p) };
}

function act(b, ip) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return { err: 'Bad request' };
  if (b.a === 'join') return join(b, ip);
  const rec = b.t ? byToken.get(String(b.t)) : null;
  if (!rec) return { err: 'Not joined' };
  const { S, p } = rec;
  // each seat has its own limit, so players sharing an address never slow each other down
  if (b.a !== 'leave' && !hit('seat:' + p.t, SEAT_MAX, 10000)) return { err: 'Too many requests. Please slow down.', state: view(S, p) };
  if (b.a !== 'leave' && (!p.on || p.bot)) {
    p.on = true; p.bot = false; p.left = false; p.deadline = 0;
    clearTimeout(p.dtimer); clearTimeout(p.btimer);
  }
  if (b.a === 'start') {
    if (p.id !== hostId(S)) return { err: 'Only the host can deal', state: view(S, p) };
    if (S.phase === 'playing') return { err: 'A round is in progress', state: view(S, p) };
    if (S.phase === 'final') return { err: 'The game has ended. Start a new game first', state: view(S, p) };
    if (S.phase === 'invalid' && S.invalidated && !S.invalidated.canDeal) {
      return { err: 'Please wait 5 seconds before starting a new round', state: view(S, p) };
    }
    const r = start(S);
    return { ...r, state: view(S, p) };
  }
  if (b.a === 'resetscores') {
    if (p.id !== hostId(S)) return { err: 'Only the host can reset scores', state: view(S, p) };
    if (S.phase === 'playing') return { err: 'Cannot reset during an active round', state: view(S, p) };
    S.round = 0; S.history = []; S.joins = []; S.gone = [];
    S.players.forEach(q => { q.score = 0; q.roundPts = 0; q.leftCards = []; });
    notify(S, 'The host reset all table scores to 0.');
    push(S); return { state: view(S, p) };
  }
  // The host ends the game after a round: everyone sees the overall winner and every round's points.
  if (b.a === 'endgame') {
    if (p.id !== hostId(S)) return { err: 'Only the host can end the game', state: view(S, p) };
    if (S.phase !== 'over' && S.phase !== 'invalid') return { err: 'Finish the round first', state: view(S, p) };
    if (!S.history.length) return { err: 'Play at least one round first', state: view(S, p) };
    clearTimeout(S.timer);
    S.phase = 'final'; S.invalidated = null;
    addLog(S, 'Game over after ' + S.history.length + ' round' + (S.history.length === 1 ? '' : 's'));
    push(S); return { state: view(S, p) };
  }
  // From the final results: scores and history cleared, back to the lobby so people can join or leave.
  if (b.a === 'newgame') {
    if (p.id !== hostId(S)) return { err: 'Only the host can start a new game', state: view(S, p) };
    if (S.phase !== 'final') return { err: 'End the game first', state: view(S, p) };
    S.phase = 'lobby'; S.round = 0; S.history = []; S.joins = []; S.gone = []; S.turn = -1;
    S.board = [null, null, null, null]; S.started = false; S.places = 0; S.last = -1; S.removed = []; S.alerts = [];
    S.players.forEach(q => { q.score = 0; q.roundPts = 0; q.leftCards = []; q.hand = []; q.place = 0; q.done = false; q.spectator = false; });
    notify(S, 'New game! Scores are back to 0.', 'join');
    push(S); return { state: view(S, p) };
  }
  if (b.a === 'play') {
    const cid = Number.isInteger(b.id) ? b.id : -1;
    if (S.phase !== 'playing' || S.players[S.turn] !== p) return { err: 'Not your turn', state: view(S, p) };
    if (!p.hand.includes(cid) || !canPlay(S, cid)) return { err: 'That card cannot be played', state: view(S, p) };
    play(S, p, cid); return { state: view(S, p) };
  }
  if (b.a === 'pass') {
    if (S.phase !== 'playing' || S.players[S.turn] !== p) return { err: 'Not your turn', state: view(S, p) };
    if (legal(S, p).length) return { err: 'You have a card you can play', state: view(S, p) };
    doPass(S, p); return { state: view(S, p) };
  }
  if (b.a === 'skipwait') {
    if (p.id !== hostId(S)) return { err: 'Only the host can do that', state: view(S, p) };
    const wp = findWaitingPlayer(S);
    if (!wp) return { err: 'Nobody to skip', state: view(S, p) };
    clearTimeout(wp.dtimer); clearTimeout(wp.btimer);
    wp.bot = true; wp.deadline = 0;
    notify(S, 'The host stopped waiting. A bot is playing for ' + wp.name + '.', 'leave');
    push(S); return { state: view(S, p) };
  }
  if (b.a === 'leave') {
    const othersOnline = S.players.some(x => x !== p && x.on && !x.left);
    if (!othersOnline) {
      dropRoom(S);
      return {};
    }
    if (S.phase === 'playing' && !p.spectator && !p.done) {
      p.left = true; p.bot = false; p.on = false; p.deadline = Date.now() + GRACE; p.announced = true;
      clearTimeout(p.dtimer); clearTimeout(p.btimer);
      for (const r of conns.get(p.t) || []) try { r.end(); } catch (e) {}
      conns.delete(p.t);
      notify(S, p.name + ' left the game. Waiting ' + Math.round(GRACE / 1000) + 's before a bot plays their cards.', 'leave');
      p.btimer = setTimeout(() => {
        if (p.on || !rooms.has(S.code)) return;
        p.bot = true; p.deadline = 0;
        notify(S, p.name + ' didn\u2019t return in ' + Math.round(GRACE / 1000) + 's — a bot is playing their cards.', 'leave');
        push(S);
      }, GRACE);
    } else {
      notify(S, p.name + ' left the table.', 'leave');
      forgetPlayer(S, p);
    }
    scheduleIdle(S);
    if (rooms.has(S.code) && S.players.length) push(S);
    return {};
  }
  if (b.a === 'chat') {
    const now = Date.now();
    if (b.phrase !== undefined || b.custom !== undefined) {
      let text;
      if (b.custom !== undefined) {
        text = clean(b.custom).slice(0, MY_LINE_MAX).trim();
        if (!text) return { err: 'Write your line first', state: view(S, p) };
      } else {
        const i = b.phrase;
        if (!Number.isInteger(i) || i < 0 || i >= PHRASES.length) return { err: 'Unknown phrase', state: view(S, p) };
        text = PHRASES[i];
      }
      if ((p.phraseAt && now - p.phraseAt < PHRASE_GAP) || (p.chatAt && now - p.chatAt < 400)) return { err: 'Wait a moment before sending again', state: view(S, p) };
      p.phraseAt = p.chatAt = now;
      addChat(S, p.name, text, false, 'phrase', { pid: p.id }); push(S); return { state: view(S, p) };
    }
    const text = clean(b.msg).slice(0, 160).trim();
    if (!text) return { err: 'Type a message first', state: view(S, p) };
    if (p.chatAt && now - p.chatAt < 400) return { err: 'Wait a moment before sending again', state: view(S, p) };
    p.chatAt = now;
    addChat(S, p.name, text, false, '', { pid: p.id }); push(S); return { state: view(S, p) };
  }
  return { err: 'Unknown action' };
}

function json(res, status, obj) {
  res.writeHead(status, { ...SEC_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function handle(req, res) {
  let u;
  try { u = new URL(req.url, 'http://localhost'); } catch (e) { res.writeHead(400, SEC_HEADERS); return res.end(); }
  // the proxy terminated plain http: send the visitor to the https origin (never to a client-supplied host)
  if (FORCE_HTTPS && u.pathname !== '/health' && String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'http') {
    res.writeHead(301, { ...SEC_HEADERS, Location: PUBLIC_ORIGIN + u.pathname + u.search }); return res.end();
  }
  if ((req.method === 'GET' || req.method === 'HEAD') && (u.pathname === '/' || u.pathname === '/index.html')) {
    if (wantsCard(req)) {
      notePreview(req, 'card');
      const r = (u.searchParams.get('r') || '').toUpperCase(), card = previewPage(/^[A-Z0-9]{3,8}$/.test(r) ? r : '');
      res.writeHead(200, { ...SEC_HEADERS, 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'Content-Length': card.length, Vary: 'User-Agent, Accept-Encoding' });
      return res.end(req.method === 'HEAD' ? undefined : card);
    }
    if (u.searchParams.has('r') && !req.headers['sec-fetch-mode']) notePreview(req, 'full page'); // maybe a preview fetcher posing as a browser
    const head = { ...SEC_HEADERS, 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', ETag: INDEX_ETAG, Vary: 'User-Agent, Accept-Encoding' };
    if (req.headers['if-none-match'] === INDEX_ETAG) { res.writeHead(304, head); return res.end(); }
    const ae = String(req.headers['accept-encoding'] || '');
    let body = INDEX_HTML;
    if (/\bbr\b/.test(ae)) { body = INDEX_BR; head['Content-Encoding'] = 'br'; }
    else if (/\bgzip\b/.test(ae)) { body = INDEX_GZ; head['Content-Encoding'] = 'gzip'; }
    head['Content-Length'] = body.length;
    res.writeHead(200, head);
    return res.end(req.method === 'HEAD' ? undefined : body);
  }
  if ((req.method === 'GET' || req.method === 'HEAD') && u.pathname === '/og.jpg') {
    notePreview(req, 'picture');
    res.writeHead(200, { ...SEC_HEADERS, 'Cross-Origin-Resource-Policy': 'cross-origin', 'Content-Type': 'image/jpeg', 'Content-Length': OG_IMG.length, 'Cache-Control': 'public, max-age=86400' });
    return res.end(req.method === 'HEAD' ? undefined : OG_IMG);
  }
  if (req.method === 'GET' && u.pathname === '/health') {
    res.writeHead(200, { ...SEC_HEADERS, 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
    return res.end('ok');
  }
  if (req.method === 'GET' && u.pathname === '/events') {
    // per address only as a flood guard: a whole table can share one Wi-Fi or carrier address
    if (!checkRate(req, IP_FLOOD_MAX, 10000)) { res.writeHead(429, { ...SEC_HEADERS, 'Retry-After': '2' }); return res.end(); }
    const token = u.searchParams.get('t') || '';
    const rec = byToken.get(token);
    if (!rec) { res.writeHead(404, SEC_HEADERS); return res.end(); }
    const { S, p } = rec;
    res.writeHead(200, { ...SEC_HEADERS, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    req.socket.setNoDelay(true);
    res.on('error', () => {});
    res.write('retry: 1500\n\n');
    if (!conns.has(p.t)) conns.set(p.t, new Set());
    const streams = conns.get(p.t);
    streams.add(res);
    // a token can only hold a few streams (tabs); the oldest is closed first
    while (streams.size > SSE_PER_TOKEN) { const old = streams.values().next().value; streams.delete(old); old.destroy(); }
    const was = !p.on;
    p.on = true; p.left = false; p.bot = false; p.deadline = 0;
    clearTimeout(S.idle); clearTimeout(p.dtimer); clearTimeout(p.btimer);
    if (!p.joinedOnce) {
      p.joinedOnce = true;
      addChat(S, '', p.name + ' joined the table.', true, 'join');
    } else if (was && (p.announced || p.rejoining)) {
      p.announced = false;
      p.rejoining = false;
      notify(S, p.name + ' rejoined the game' + (S.phase === 'playing' && p.hand.length ? ' (' + p.hand.length + ' cards)' : '') + '.', 'join');
    }
    res.on('close', () => {
      const set = conns.get(token); if (set) set.delete(res);
      if (set && set.size) return;
      const cur = byToken.get(token); if (!cur || cur.p !== p || p.left) return;
      p.on = false;
      if (S.phase !== 'playing') {
        p.dtimer = setTimeout(() => {
          if (!p.on && S.phase !== 'playing' && rooms.get(S.code) === S) {
            addChat(S, '', p.name + ' left the table.', true, 'leave');
            forgetPlayer(S, p);
            if (S.players.length) push(S);
            scheduleIdle(S);
          }
        }, 20000);
      } else if (!p.spectator && !p.done) {
        startGrace(S, p);
      }
      scheduleIdle(S);
      if (rooms.get(S.code) === S) push(S);
    });
    return push(S);
  }
  if (req.method === 'POST' && u.pathname === '/voice') {
    if (!checkRate(req, IP_FLOOD_MAX, 10000)) { res.setHeader('Retry-After', '2'); return json(res, 429, { err: 'Too many requests. Please slow down.' }); }
    const origin = req.headers.origin;
    try { if (origin && req.headers.host && new URL(origin).host !== req.headers.host) return json(res, 403, { err: 'Cross-origin request blocked' }); }
    catch (e) { return json(res, 400, { err: 'Invalid origin' }); }
    return voiceUpload(req, res, u);
  }
  if (req.method === 'POST' && u.pathname === '/talk') {
    // its own per-address bucket: a talker posts 4 pieces a second, and a table often shares one Wi-Fi address
    if (!hit('talkip:' + clientIp(req), 600, 10000)) { req.resume(); res.setHeader('Retry-After', '2'); return json(res, 429, { err: 'Too many requests. Please slow down.' }); }
    const origin = req.headers.origin;
    try { if (origin && req.headers.host && new URL(origin).host !== req.headers.host) { req.resume(); return json(res, 403, { err: 'Cross-origin request blocked' }); } }
    catch (e) { req.resume(); return json(res, 400, { err: 'Invalid origin' }); }
    return talkPost(req, res, u);
  }
  if ((req.method === 'GET' || req.method === 'HEAD') && u.pathname.startsWith('/voice/')) {
    if (!checkRate(req, IP_FLOOD_MAX, 10000)) { res.writeHead(429, { ...SEC_HEADERS, 'Retry-After': '2' }); return res.end(); }
    return voiceGet(req, res, u, u.pathname.slice(7));
  }
  if (req.method === 'POST' && u.pathname === '/api') {
    warnIfProxied(req);
    // per address only as a flood guard; each seat gets its own limit in act()
    if (!checkRate(req, IP_FLOOD_MAX, 10000)) { res.setHeader('Retry-After', '2'); return json(res, 429, { err: 'Too many requests. Please slow down.' }); }
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    if (!ct.includes('application/json')) return json(res, 415, { err: 'Expected application/json' });
    const origin = req.headers.origin;
    if (origin && req.headers.host) {
      try {
        if (new URL(origin).host !== req.headers.host) return json(res, 403, { err: 'Cross-origin request blocked' });
      } catch (e) {
        return json(res, 400, { err: 'Invalid origin' });
      }
    }
    if (+req.headers['content-length'] > BODY_MAX) { res.setHeader('Connection', 'close'); return json(res, 413, { err: 'Request too large' }); }
    const ip = clientIp(req);
    let body = '', aborted = false;
    req.setEncoding('utf8');
    req.on('error', () => { aborted = true; });
    req.on('data', c => {
      body += c;
      if (body.length > BODY_MAX) { aborted = true; req.destroy(); }
    });
    req.on('end', () => {
      if (aborted) return;
      let out;
      try { out = act(JSON.parse(body), ip); } catch (e) { out = { err: 'Bad request' }; }
      json(res, 200, out);
    });
    return;
  }
  res.writeHead(404, SEC_HEADERS); res.end();
}

function createAppServer() {
  const server = http.createServer((req, res) => {
    // a bug in one request must never take every table down with it
    try { handle(req, res); } catch (e) {
      console.error('request failed:', e);
      try { if (!res.headersSent) res.writeHead(500, SEC_HEADERS); res.end(); } catch (e2) {}
    }
  });
  // slow or stalled clients are cut off (these only cover receiving a request; SSE responses stay open)
  server.headersTimeout = 10000;
  server.requestTimeout = 15000;
  server.keepAliveTimeout = 65000; // longer than typical proxy idle timeouts, so the proxy closes first
  server.maxHeadersCount = 64;
  server.on('clientError', (err, socket) => { if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); else socket.destroy(); });
  return server;
}

if (require.main === module) {
  const server = createAppServer();
  server.listen(PORT, '0.0.0.0', () => {
    console.log('\n  SEVENS is on the internet. Open:\n');
    console.log('    http://localhost:' + PORT);
    console.log('\n  Share the table link shown in the lobby (/?r=CODE). Empty rooms close after 1 minute.\n');
    if (PUBLIC_ORIGIN) console.log('  Public address: ' + PUBLIC_ORIGIN + (FORCE_HTTPS ? ' (http redirects to https)' : ''));
    if (ON_RENDER) console.log('  Render detected: TRUST_PROXY=' + TRUST_PROXY + ', client IP header: ' + (CLIENT_IP_HEADER || 'none') + ', bot think ' + BOT_MS + 'ms (' + BOT_SHARE_MS + 'ms/s)');
    console.log('');
  });
  const beat = setInterval(() => {
    for (const set of conns.values()) for (const r of set) sseWrite(r, ': hb\n\n');
    const now = Date.now();
    for (const [key, rec] of rateMap) if (now > rec.resetAt) rateMap.delete(key);
    sweepClips();
  }, 15000);
  // If the event loop stalls (a starved CPU, a slow bot), say so in the log, at most once a minute.
  const lag = require('perf_hooks').monitorEventLoopDelay({ resolution: 20 }); lag.enable();
  const lagCheck = setInterval(() => {
    const worst = lag.max / 1e6;
    if (worst > 200) console.warn('Event loop stalled up to ' + Math.round(worst) + 'ms in the last minute (p99 ' + Math.round(lag.percentile(99) / 1e6) + 'ms, ' + rooms.size + ' tables).');
    lag.reset();
  }, 60000);
  lagCheck.unref();
  // All state is in memory: log unexpected errors and keep serving rather than dropping every game.
  process.on('uncaughtException', e => console.error('uncaught:', e));
  process.on('unhandledRejection', e => console.error('unhandled rejection:', e));
  const shutdown = () => {
    clearInterval(beat);
    for (const set of conns.values()) for (const r of set) try { r.end(); } catch (e) {}
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);
}

module.exports = { removedFor,  botChoose, heurChoose, evalMove, cardPts, handPts, hasFourKings, canFinishInThree, createAppServer, rooms, byToken, GRACE, INVALID_WAIT, PHRASES, voiceBytes: () => voiceTotal, sweepClips, wavFromUlaw, LIVE_TALK };