// Swing City multiplayer relay -- a Cloudflare Worker + Durable Object.
//
// Deliberately dumb: the Durable Object is a pure broadcast relay, no
// server-side physics or state authority. Every connected client sends its
// own position/state ~15x/sec; the DO fans that out to everyone else
// as-is. "Joust" hits (Alex: "landing on top of another player makes them
// explode"), stick "poke" hits (Alex: "carrying a jousting stick ... allows
// players to explode each other directly" -- a second, distinct way to
// trigger the same kill), and regular player-to-player "knocks" (Alex: "we
// should be able to knock each other around just like cars") are all
// detected CLIENT-SIDE by the ATTACKING player (same as every other
// collision in this game -- it has no server-authoritative physics anywhere,
// so this matches the existing architecture rather than introducing a new
// one) and reported as a single message ({type:'joust'} / {type:'poke'} /
// {type:'knock'}); the DO just re-broadcasts that as {type:'jousted'} /
// {type:'poked'} / {type:'knocked'} so every client (including the victim)
// finds out at the same time, and only the named victim's OWN client
// applies the resulting death/impulse to itself.
//
// Uses the WebSocket Hibernation API (state.acceptWebSocket, not the older
// addEventListener pattern) so an idle room with open-but-silent sockets
// doesn't have to keep the Durable Object pinned in memory between
// messages -- the recommended modern pattern for this exact "many open
// sockets, bursty traffic" shape.

const COLORS = [0xff5566, 0x55ddff, 0xffe066, 0x8fff8f, 0xc98fff, 0xff9f4d];

// Standard HSL->RGB->hex conversion (Workers have no DOM/Color API) --
// used only as the >6-concurrent-players fallback in pickUniqueColor.
function hslToHex(h, s, l) {
  const k = n => (n + h * 12) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = n => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  const toHex = n => Math.round(f(n) * 255);
  return (toHex(0) << 16) | (toHex(8) << 8) | toHex(4);
}

// Daily leaderboard (Alex: "a daily leaderboard, separate from the current
// session... refresh all the scores" at midnight EST). No cron/reset job
// needed: the board is keyed by the current EST calendar date, so a new day
// simply reads/writes a fresh, empty key -- storage for old dates is just
// never touched again (Durable Object storage is cheap enough not to
// bother expiring it). Uses `state.storage` (not in-memory), so it survives
// the DO being evicted between bursts of traffic, same as any other
// Cloudflare Durable Object persistence.
const EST_FMT = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });
function estDateKey() { return EST_FMT.format(new Date()); }

const ROOM_CAPACITY = 32;
const MAX_MESSAGES_PER_SECOND = 60; // normal state updates run at 15 Hz
const MAX_FRAME_BYTES = 32 * 1024;
const encoder = new TextEncoder();
const bounded = (n, limit) => Number.isFinite(n) && Math.abs(n) <= limit;
const vector = (v, limit = 1e6) => Array.isArray(v) && v.length === 3 && v.every(n => bounded(n, limit));
const validScore = n => Number.isSafeInteger(n) && n >= 0;
const initialsOf = s => typeof s === 'string' ? s.slice(0, 3).toUpperCase().slice(0, 3) : '';
const effects = new Set([
  'giant', 'tiny', 'fly', 'lowg', 'speed', 'superjump', 'invincible', 'fire',
  'energyblast', 'pong', 'bomber', 'ghost', 'webanywhere', 'magnet', 'confetti',
  'zombiesummon', 'disco', 'slow', 'shrinktag', 'shrunk', 'torusext', 'longlance',
]);
const hitTypes = new Map([
  ['joust', 'jousted'], ['poke', 'poked'], ['powerkill', 'powerkilled'],
  ['shrinktag', 'shrinktagged'], ['knock', 'knocked'], ['armpush', 'armpushed'],
]);

// Retaining the top 20 is sufficient: scores only increase, and clients
// only see these rows. Also handles the original uncapped daily records.
function rankedBoard(board) {
  return Object.entries(board || {}).filter(([, row]) => row && validScore(row.score))
    .sort(([, a], [, b]) => b.score - a.score).slice(0, 20);
}

export class Room {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  sockets(tag) {
    // A failed close can leave an already announced departure in getWebSockets.
    return this.state.getWebSockets(tag).filter(ws => ws.readyState === 1 && !ws.deserializeAttachment()?.left);
  }

  pickUniqueColor(peers) {
    const used = new Set(peers.map(ws => this.metadata(ws).color));
    const free = COLORS.filter(c => !used.has(c));
    if (free.length) return free[Math.floor(Math.random() * free.length)];
    let color = hslToHex(Math.random(), 0.65, 0.6);
    // An odd stride visits each 24-bit color once. At most peers.length
    // occupied colors can precede the first free one.
    while (used.has(color)) color = (color + 0x9e3779) & 0xffffff;
    return color;
  }

  async fetch(request) {
    if (request.method !== 'GET' || request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('expected websocket', { status: 426 });
    }
    // Serialize the capacity check, daily snapshot and roster publication.
    // Existing peers cannot see a half-joined player during storage I/O.
    return this.state.blockConcurrencyWhile(async () => {
      const peers = this.sockets();
      if (peers.length >= ROOM_CAPACITY) return new Response('room full', { status: 503 });
      const id = crypto.randomUUID();
      const color = this.pickUniqueColor(peers);
      const date = estDateKey();
      const key = 'today:' + date;
      let previous, board;
      try {
        [previous, board] = await Promise.all([
          this.state.storage.get(key),
          this.state.storage.transaction(async txn => {
            const dailyKey = 'daily:' + date;
            const rows = await txn.get(dailyKey);
            const top = rankedBoard(rows);
            // A quiet room may never submit another qualifying score today.
            if (rows && Object.keys(rows).length > top.length) {
              await txn.put(dailyKey, Object.fromEntries(top));
            }
            return top.map(([, row]) => row);
          }),
        ]);
      } catch {
        // An exception escaping blockConcurrencyWhile resets the whole room.
        return new Response('room storage unavailable', { status: 503 });
      }
      // Old deployments stored an array of unique connection IDs.
      const count = (Array.isArray(previous) ? previous.length : previous || 0) + 1;
      const [client, server] = Object.values(new WebSocketPair());
      this.state.acceptWebSocket(server, [id, String(color)]);
      server.serializeAttachment({ id, color });
      try {
        server.send(JSON.stringify({ type: 'welcome', id, color }));
        for (const ws of peers) {
          const other = this.metadata(ws);
          server.send(JSON.stringify({ type: 'join', id: other.id, color: other.color }));
        }
        server.send(JSON.stringify({ type: 'dailyboard', date, entries: board }));
        await this.state.storage.put(key, count);
      } catch {
        this.disconnect(server, false);
        return new Response('could not join room', { status: 503 });
      }
      this.broadcast({ type: 'join', id, color }, server);
      this.broadcast({ type: 'today', count });
      return new Response(null, { status: 101, webSocket: client });
    });
  }

  metadata(ws) {
    const saved = ws.deserializeAttachment();
    if (saved) return saved;
    // Sockets accepted by the previous deployment only have tags.
    const tags = this.state.getTags(ws);
    const color = tags.find(tag => /^\d+$/.test(tag));
    return { id: tags.find(tag => tag !== color), color: Number(color) };
  }

  async webSocketMessage(ws, message) {
    if (ws.readyState !== 1) return;
    const meta = this.metadata(ws);
    if (!meta.id || meta.left) return;
    const now = Date.now();
    if (meta.start == null || now - meta.start >= 1000 || now < meta.start) {
      meta.start = now;
      meta.count = 0;
    }
    if (meta.count >= MAX_MESSAGES_PER_SECOND) return;
    meta.count++;
    ws.serializeAttachment(meta); // rate window survives hibernation
    if (typeof message !== 'string' || message.length > MAX_FRAME_BYTES ||
        (message.length > MAX_FRAME_BYTES / 3 && encoder.encode(message).length > MAX_FRAME_BYTES)) return;
    let msg;
    try { msg = JSON.parse(message); } catch { return; }
    if (!msg || typeof msg.type !== 'string') return;
    const { id, color } = meta;
    const initials = initialsOf(msg.initials);

    if (msg.type === 'state') {
      if (!vector(msg.pos) || !bounded(msg.yaw, 1e6) || (msg.anchor != null && !vector(msg.anchor))) return;
      this.broadcast({
        type: 'state', id, color, pos: msg.pos, yaw: msg.yaw,
        anchor: msg.anchor ?? null, alive: msg.alive !== false, initials,
        score: validScore(msg.score) ? msg.score : 0, kills: validScore(msg.kills) ? msg.kills : 0,
      }, ws);
    } else if (hitTypes.has(msg.type)) {
      if (typeof msg.victimId !== 'string' || msg.victimId.length !== 36 ||
          msg.victimId === id || !this.sockets(msg.victimId).length) return;
      const hit = { type: hitTypes.get(msg.type), victimId: msg.victimId };
      if (msg.type !== 'armpush') hit.byId = id;
      if (msg.type === 'shrinktag') hit.byColor = color;
      if (msg.type === 'armpush' || msg.type === 'knock') {
        if (!vector(msg.dir, 1.000001)) return;
        hit.dir = msg.dir;
        if (msg.type === 'knock' && msg.momentum != null) {
          if (!bounded(msg.momentum, 1e6) || msg.momentum < 0) return;
          hit.momentum = msg.momentum;
        }
        if (msg.type === 'armpush') {
          if (msg.speed != null && (!bounded(msg.speed, 1e6) || msg.speed < 0)) return;
          hit.speed = msg.speed ?? 0;
        }
      }
      this.broadcast(hit);
    } else if (msg.type === 'leader' && typeof msg.initials === 'string' && validScore(msg.score)) {
      this.broadcast({ type: 'leader', id, initials, score: msg.score });
    } else if (msg.type === 'dailyscore' && typeof msg.initials === 'string' && validScore(msg.score)) {
      const date = estDateKey();
      const key = 'daily:' + date;
      const entries = await this.state.storage.transaction(async txn => {
        const board = await txn.get(key) || {};
        if (board[id] && board[id].score >= msg.score) return;
        board[id] = { initials, score: msg.score, color };
        const top = rankedBoard(board);
        if (!top.some(([playerId]) => playerId === id)) return;
        await txn.put(key, Object.fromEntries(top));
        return top.map(([, row]) => row);
      });
      if (entries) this.broadcast({ type: 'dailyboard', date, entries });
    } else if (msg.type === 'analytics') {
      const report = msg.report;
      if (!report || typeof report !== 'object' || Array.isArray(report)) return;
      const { playSeconds = 0, orbs = 0, errors = [] } = report;
      if (!bounded(playSeconds, Number.MAX_SAFE_INTEGER) || playSeconds < 0 || !validScore(orbs) ||
          !Array.isArray(errors) || !errors.every(e => typeof e === 'string')) return;
      const key = 'analytics:' + estDateKey();
      await this.state.storage.transaction(async txn => {
        const agg = await txn.get(key) || { reportCount: 0, totalPlaySeconds: 0, totalOrbs: 0, errorCount: 0, errorSamples: [] };
        agg.reportCount++;
        agg.totalPlaySeconds = Math.min(Number.MAX_SAFE_INTEGER, agg.totalPlaySeconds + playSeconds);
        agg.totalOrbs = Math.min(Number.MAX_SAFE_INTEGER, agg.totalOrbs + orbs);
        agg.errorCount += errors.length;
        for (const e of errors.slice(0, 20 - agg.errorSamples.length)) agg.errorSamples.push(e.slice(0, 200));
        await txn.put(key, agg);
      });
    } else if (msg.type === 'pickup' && vector(msg.pos) && validScore(msg.amount ?? 0)) {
      this.broadcast({ type: 'pickup', pos: msg.pos, amount: msg.amount ?? 0 }, ws);
    } else if (msg.type === 'effect' && effects.has(msg.name)) {
      if (msg.world != null && typeof msg.world !== 'boolean') return;
      const world = msg.world === true;
      const effect = { type: 'poweractivated', name: msg.name, world, byId: id, color, initials };
      if (world) {
        if (msg.pos != null && !vector(msg.pos)) return;
        effect.pos = msg.pos ?? null;
      }
      this.broadcast(effect, world ? null : ws);
    }
  }

  disconnect(ws, announce = true) {
    const meta = this.metadata(ws);
    if (meta.left) return;
    ws.serializeAttachment({ ...meta, left: true });
    try { ws.close(1000, 'disconnected'); } catch { /* already closed */ }
    if (announce && meta.id) this.broadcast({ type: 'leave', id: meta.id }, ws);
  }

  webSocketClose(ws) { this.disconnect(ws); }
  webSocketError(ws) { this.disconnect(ws); }

  broadcast(obj, exclude) {
    const json = JSON.stringify(obj);
    const failed = [];
    for (const ws of this.sockets()) {
      if (ws === exclude) continue;
      try { ws.send(json); } catch { failed.push(ws); }
    }
    for (const ws of failed) this.disconnect(ws);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== '/ws') return new Response('swing-city multiplayer relay -- connect to /ws', { status: 200 });
    // Single shared room for the whole game (Alex didn't ask for room
    // codes/lobbies) -- everyone who connects lands in the same session.
    const id = env.ROOM.idFromName('main');
    const stub = env.ROOM.get(id);
    return stub.fetch(request);
  },
};
