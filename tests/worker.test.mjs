import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { after, before, test } from 'node:test';
import worker, { Room } from '../multiplayer/worker.js';

class Socket {
  readyState = 1;
  received = [];
  attachment = null;

  send(text) {
    if (this.readyState !== 1 || this.failSend) throw Error('socket unavailable');
    this.received.push(JSON.parse(text));
  }
  close() { this.readyState = 3; }
  serializeAttachment(data) { this.attachment = structuredClone(data); }
  deserializeAttachment() { return structuredClone(this.attachment); }
  take() { return this.received.splice(0); }
}

class Pair {
  constructor() {
    this[0] = {};
    this[1] = this[0].peer = new Socket();
  }
}

// Node's Fetch API has no Worker-style 101 response or WebSocketPair.
const NativeResponse = globalThis.Response;
const originalPair = globalThis.WebSocketPair;
before(() => {
  globalThis.WebSocketPair = Pair;
  globalThis.Response = class {
    constructor(body, options) {
      if (options.status !== 101) return new NativeResponse(body, options);
      this.status = options.status;
      this.webSocket = options.webSocket;
    }
  };
});
after(() => {
  globalThis.Response = NativeResponse;
  if (originalPair === undefined) delete globalThis.WebSocketPair;
  else globalThis.WebSocketPair = originalPair;
});

class Storage {
  values = new Map();
  pending = Promise.resolve();
  async get(key) { return structuredClone(this.values.get(key)); }
  async put(key, value) { this.values.set(key, structuredClone(value)); }
  transaction(fn) {
    const result = this.pending.then(() => fn(this));
    this.pending = result.catch(() => {});
    return result;
  }
}

class State {
  storage = new Storage();
  tags = new Map();
  pending = Promise.resolve();
  acceptWebSocket(ws, tags) { this.tags.set(ws, tags); }
  getTags(ws) { return this.tags.get(ws) ?? []; }
  // Retain closed sockets until the test delivers their close callback.
  getWebSockets(tag) { return [...this.tags.keys()].filter(ws => !tag || this.getTags(ws).includes(tag)); }
  blockConcurrencyWhile(fn) {
    const result = this.pending.then(fn);
    this.pending = result.catch(() => {});
    return result;
  }
}
const request = (upgrade = 'websocket') => new Request('https://room.invalid/ws', { headers: { Upgrade: upgrade } });
async function join(room) {
  const response = await room.fetch(request('WebSocket'));
  assert.equal(response.status, 101);
  return response.webSocket.peer;
}
const send = (room, ws, msg) => room.webSocketMessage(ws, JSON.stringify(msg));
function valueFor(storage, prefix) {
  const matches = [...storage.values].filter(([key]) => key.startsWith(prefix));
  assert.equal(matches.length, 1);
  return matches[0][1];
}

test('the public route forwards /ws to main and rejects non-upgrades in the room', async () => {
  const room = new Room(new State());
  const env = { ROOM: { idFromName(name) { assert.equal(name, 'main'); return 7; },
    get(id) { assert.equal(id, 7); return room; } } };
  assert.equal((await worker.fetch(new Request('https://room.invalid/'), {})).status, 200);
  assert.equal((await worker.fetch(new Request('https://room.invalid/ws'), env)).status, 426);
  assert.equal((await worker.fetch(new Request(request(), { method: 'POST' }), env)).status, 426);
  assert.equal((await worker.fetch(request(), env)).status, 101);
});

test('join sends the newcomer a roster and peers its identity in wire order', async () => {
  const state = new State(), room = new Room(state);
  const a = await join(room);
  const [first, board, today] = a.take();
  assert.equal(first.type, 'welcome');
  assert.equal(first.id, state.getTags(a)[0]);
  assert.deepEqual(board.entries, []);
  assert.equal(board.type, 'dailyboard');
  assert.deepEqual(today, { type: 'today', count: 1 });
  const b = await join(room);
  const [second, roster, daily, total] = b.take();
  assert.notEqual(first.id, second.id);
  assert.notEqual(first.color, second.color);
  assert.deepEqual(roster, { ...first, type: 'join' });
  assert.deepEqual(daily, board);
  assert.deepEqual(total, { type: 'today', count: 2 });
  assert.deepEqual(a.take(), [{ ...second, type: 'join' }, total]);
});

test('state, pickup and effect preserve sender exclusion, authority and optional fields', async () => {
  const room = new Room(new State()), a = await join(room), b = await join(room);
  const { id, color } = a.take()[0];
  b.take();
  const pos = [-8, 3.5, 14], anchor = [0, 9, 2];
  await send(room, a, { type: 'state', pos, yaw: -1.5, anchor, alive: false, initials: 'alex', kills: 4, score: 91 });
  assert.deepEqual(b.take(), [{ type: 'state', id, color, pos, yaw: -1.5, anchor, alive: false, initials: 'ALE', kills: 4, score: 91 }]);
  await send(room, a, { type: 'state', pos, yaw: 0 });
  assert.deepEqual(b.take(), [{ type: 'state', id, color, pos, yaw: 0, anchor: null, alive: true, initials: '', kills: 0, score: 0 }]);
  await send(room, a, { type: 'pickup', pos, amount: 12 });
  assert.deepEqual(b.take(), [{ type: 'pickup', pos, amount: 12 }]);
  await send(room, a, { type: 'effect', name: 'fly', initials: 'abc', world: false });
  assert.deepEqual(b.take(), [{ type: 'poweractivated', name: 'fly', byId: id, color, initials: 'ABC', world: false }]);
  assert.deepEqual(a.take(), []);
  await send(room, a, { type: 'effect', name: 'giant', world: true, pos });
  const world = [{ type: 'poweractivated', name: 'giant', world: true, byId: id, color, initials: '', pos }];
  assert.deepEqual(a.take(), world);
  assert.deepEqual(b.take(), world);
});

test('targeted events use socket identity and reach live participants including the sender', async () => {
  const room = new Room(new State()), a = await join(room), b = await join(room);
  const { id, color } = a.take()[0], victimId = b.take()[0].id;
  const dir = [0.8, 0.15, 0.6];
  for (const [type, response, fields, source] of [
    ['joust', 'jousted', {}, { byId: id }], ['poke', 'poked', {}, { byId: id }],
    ['powerkill', 'powerkilled', {}, { byId: id }], ['shrinktag', 'shrinktagged', {}, { byId: id, byColor: color }],
    ['knock', 'knocked', { dir, momentum: 1.1 }, { byId: id }], ['armpush', 'armpushed', { dir, speed: 10 }, {}],
  ]) {
    await send(room, a, { type, victimId, ...fields });
    const expected = [{ type: response, victimId, ...source, ...fields }];
    assert.deepEqual(a.take(), expected);
    assert.deepEqual(b.take(), expected);
  }
  await send(room, a, { type: 'leader', initials: 'abc', score: 7 });
  const leader = [{ type: 'leader', id, initials: 'ABC', score: 7 }];
  assert.deepEqual(b.take(), leader);
  assert.deepEqual(a.take(), leader);
});

test('malformed, incomplete and oversized messages leave peers and storage untouched', async () => {
  const state = new State(), room = new Room(state), a = await join(room), b = await join(room);
  const { id } = a.take()[0], victimId = b.take()[0].id;
  const before = structuredClone(state.storage.values);
  for (const raw of ['{', 'null', '[]', '1', '""', new ArrayBuffer(8),
    JSON.stringify({ type: 'leader', score: 1, initials: 'a'.repeat(32768) }),
    JSON.stringify({ type: 'leader', score: 1, initials: '界'.repeat(12000) })]) {
    await room.webSocketMessage(a, raw);
  }
  for (const msg of [
    { type: 'state' }, { type: 'state', pos: [1, 2], yaw: 0 }, { type: 'state', pos: [0, 0, 0], yaw: 'east' },
    { type: 'state', pos: [0, 0, 0], yaw: 1, anchor: [null, 2, 0] },
    { type: 'joust', victimId: id }, { type: 'poke', victimId: 'absent' },
    { type: 'knock', victimId, dir: [0, 0, 10] }, { type: 'armpush', victimId, dir: [0, 0, 1], speed: -1 },
    { type: 'analytics', report: [] }, { type: 'analytics', report: { errors: [{}] } },
    { type: 'leader', score: -3, initials: 'abc' }, { type: 'effect', name: 'two words' },
    { type: 'effect', name: 'fly', world: 'sometimes' }, { type: 'pickup', pos: [0, 0, 0], amount: [] },
  ]) await send(room, a, msg);
  assert.deepEqual(a.take(), []);
  assert.deepEqual(b.take(), []);
  assert.deepEqual(state.storage.values, before);
});

test('capacity reservations survive simultaneous joins; a delayed close cannot evict a replacement', async t => {
  // Force all non-palette picks to collide so the fallback is observable.
  t.mock.method(Math, 'random', () => 0.5);
  const state = new State(), room = new Room(state);
  const results = await Promise.all(Array.from({ length: 33 }, () => room.fetch(request())));
  assert.equal(results.filter(r => r.status === 503).length, 1);
  const players = results.filter(r => r.status === 101).map(r => r.webSocket.peer);
  const colors = players.map(ws => ws.received[0].color);
  assert.equal(new Set(colors).size, 32);
  const [leaving, watcher] = players;
  const { id } = leaving.received[0];
  watcher.take();
  room.webSocketError(leaving);
  const replacement = await join(room);
  new Room(state).webSocketClose(leaving);
  await send(room, leaving, { type: 'leader', initials: 'old', score: 42 });
  const events = watcher.take();
  assert.deepEqual(events.filter(e => e.type === 'leave'), [{ type: 'leave', id }]);
  assert.equal(events.some(e => e.type === 'leader'), false);
  assert.equal(replacement.received.filter(e => e.type === 'join').length, 31);
  assert.equal((await room.fetch(request())).status, 503);
});

test('failed peer sends clean up once, and late packets targeting that peer are ignored', async () => {
  const state = new State(), room = new Room(state), a = await join(room), b = await join(room);
  const victimId = b.take()[0].id;
  b.failSend = true;
  a.take();
  const c = await join(room);
  assert.equal(b.readyState, 3);
  assert.deepEqual(c.received.filter(e => e.type === 'leave'), [{ type: 'leave', id: victimId }]);
  new Room(state).webSocketClose(b);
  await send(room, a, { type: 'poke', victimId });
  assert.deepEqual(a.received.filter(e => e.type === 'leave'), [{ type: 'leave', id: victimId }]);
  assert.equal(c.received.some(e => e.type === 'poked'), false);
});

test('rate windows survive hibernation, count invalid frames, and recover independently', async t => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const state = new State(), room = new Room(state), a = await join(room), b = await join(room);
  a.take(); b.take();
  for (let i = 0; i < 59; i++) await room.webSocketMessage(a, 'null');
  const msg = { type: 'pickup', pos: [1, 2, 3], amount: 4 };
  const awakened = new Room(state);
  await send(awakened, a, msg);
  await send(awakened, a, msg);
  assert.deepEqual(b.take(), [msg]);
  await send(awakened, b, msg);
  assert.deepEqual(a.take(), [msg]);
  now += 1000;
  await send(awakened, a, msg);
  assert.deepEqual(b.take(), [msg]);
});

test('old daily records migrate to a count and bounded, monotonic top scores', async () => {
  const state = new State(), room = new Room(state);
  const first = await join(room);
  const date = first.received.find(e => e.type === 'dailyboard').date;
  const key = 'daily:' + date;
  const legacy = Object.fromEntries(Array.from({ length: 25 }, (_, i) =>
    ['old-' + i, { initials: 'OLD', score: i, color: 123 }]));
  await state.storage.put(key, legacy);
  await state.storage.put('today:' + date, ['old-a', 'old-b']);
  const b = await join(room), { id, color } = b.received[0];
  assert.equal(b.received.at(-1).count, 3);
  assert.equal(valueFor(state.storage, 'today:'), 3);
  assert.equal(b.received.find(e => e.type === 'dailyboard').entries.length, 20);
  const score = (ws, points) => send(room, ws, { type: 'dailyscore', score: points, initials: 'new', color: 0 });
  await Promise.all([score(first, 80), score(b, 100), score(b, 60)]);
  const stored = await state.storage.get(key);
  assert.equal(Object.keys(stored).length, 20);
  assert.deepEqual(stored[id], { initials: 'NEW', score: 100, color });
  assert.equal(stored[first.received[0].id].score, 80);
  const newest = await join(new Room(state));
  assert.deepEqual(newest.received.find(e => e.type === 'dailyboard').entries.slice(0, 2).map(e => e.score), [100, 80]);
});

test('analytics accumulates concurrent checkpoints privately and bounds retained samples', async () => {
  const state = new State(), room = new Room(state), a = await join(room), b = await join(room);
  a.take(); b.take();
  const report = { playSeconds: 30.5, orbs: 2, errors: Array(12).fill('e'.repeat(250)) };
  await Promise.all([send(room, a, { type: 'analytics', report }), send(room, b, { type: 'analytics', report })]);
  assert.deepEqual(valueFor(state.storage, 'analytics:'), {
    reportCount: 2, totalPlaySeconds: 61, totalOrbs: 4, errorCount: 24, errorSamples: Array(20).fill('e'.repeat(200)),
  });
  assert.deepEqual(a.take(), []);
  assert.deepEqual(b.take(), []);
});

test('existing tag-only sockets can relay and disconnect after a deployment', async () => {
  const state = new State(), legacy = new Socket(), room = new Room(state);
  const id = '00000000-0000-4000-8000-000000000001';
  state.acceptWebSocket(legacy, ['123', id]);
  const peer = await join(room);
  assert.deepEqual(peer.received[1], { type: 'join', id, color: 123 });
  peer.take();
  await send(room, legacy, { type: 'leader', initials: 'old', score: 22 });
  room.webSocketClose(legacy);
  assert.deepEqual(peer.take(), [{ type: 'leader', id, initials: 'OLD', score: 22 }, { type: 'leave', id }]);
});

test('failed initialization does not publish a phantom player or consume a seat', async t => {
  const state = new State(), room = new Room(state), a = await join(room);
  a.take();
  t.mock.method(state.storage, 'put', async () => { throw Error('storage unavailable'); }, { times: 1 });
  assert.equal((await room.fetch(request())).status, 503);
  assert.deepEqual(a.take(), []);
  assert.equal(valueFor(state.storage, 'today:'), 1);
  const closed = state.getWebSockets().find(ws => ws.readyState === 3);
  assert.ok(closed);
  room.webSocketClose(closed);
  const b = await join(room);
  assert.equal(b.received.filter(msg => msg.type === 'join').length, 1);
  assert.deepEqual(a.received.map(msg => msg.type), ['join', 'today']);
});

test('every effect named by the client still round-trips with its wire name', async () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const catalog = html.match(/const EFFECT_NAMES = (\{[\s\S]*?\n\});/)[1];
  const names = Object.keys(runInNewContext('(' + catalog + ')'));
  assert.ok(names.includes('longlance'));
  const room = new Room(new State()), a = await join(room), b = await join(room);
  b.take();
  for (const name of names) await send(room, a, { type: 'effect', name, world: false });
  assert.deepEqual(b.take().map(msg => msg.name), names);
});

test('daily storage rolls over at New York midnight', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 6, 2, 3, 59, 59) });
  const state = new State(), room = new Room(state), a = await join(room);
  const oldDate = a.received.find(msg => msg.type === 'dailyboard').date;
  await send(room, a, { type: 'dailyscore', score: 18, initials: 'DAY' });
  t.mock.timers.tick(1000);
  const b = await join(room);
  const board = b.received.find(msg => msg.type === 'dailyboard');
  assert.notEqual(board.date, oldDate);
  assert.deepEqual(board.entries, []);
  assert.equal(b.received.at(-1).count, 1);
  assert.ok(await state.storage.get('daily:' + oldDate));
});

test('joining trims legacy storage even without a new high score', async () => {
  const state = new State(), room = new Room(state);
  const first = await join(room);
  const date = first.received.find(e => e.type === 'dailyboard').date;
  const key = 'daily:' + date;
  const rows = Array.from({ length: 25 }, (_, i) =>
    ['old-' + i, { score: 100 + i, initials: 'OLD', color: i }]);
  await state.storage.put(key, Object.fromEntries(rows));
  const peer = await join(room);
  const expected = rows.slice(-20).reverse();
  assert.deepEqual(await state.storage.get(key), Object.fromEntries(expected));
  assert.deepEqual(peer.received.find(e => e.type === 'dailyboard').entries, expected.map(([, row]) => row));
  await send(room, peer, { type: 'dailyscore', score: 1, initials: 'NEW' });
  assert.equal(Object.keys(await state.storage.get(key)).length, 20);
  assert.deepEqual(await state.storage.get(key), Object.fromEntries(expected));
});

test('a failed close cannot restore a departed player on wake', async t => {
  const state = new State(), room = new Room(state);
  const a = await join(room), b = await join(room);
  const victimId = b.received[0].id;
  t.mock.method(b, 'close', () => { throw Error('close failed'); });
  a.take(); b.take();
  room.webSocketError(b);
  assert.deepEqual(a.take(), [{ type: 'leave', id: victimId }]);
  const awake = new Room(state);
  const c = await join(awake);
  await send(awake, a, { type: 'poke', victimId });
  assert.equal(c.received.some(e => e.type === 'join' && e.id === victimId), false);
  assert.equal(c.received.some(e => e.type === 'poked'), false);
  assert.deepEqual(b.take(), []);
});

// Exercise the shipped frame loops and send sites with a real Room. Stationary
// remote poses model invincibility during fire or one swing before feedback.
// No rendering, hand tracking, transport latency or remote physics here.
class Vec {
  constructor(x = 0, y = 0, z = 0) { Object.assign(this, { x, y, z }); }
  copy(v) { return Object.assign(this, v); }
  clone() { return new Vec().copy(this); }
  sub(v) { return this.addScaledVector(v, -1); }
  addScaledVector(v, k) { this.x += k*v.x; this.y += k*v.y; this.z += k*v.z; return this; }
  divideScalar(k) { this.x /= k; this.y /= k; this.z /= k; return this; }
  length() { return Math.hypot(this.x, this.y, this.z); }
  normalize() { return this.divideScalar(this.length()); }
  distanceTo(v) { return this.clone().sub(v).length(); }
  lerp(v, t) { return this.addScaledVector(v.clone().sub(this), t); }
}

function playClient(sender, peers, now, wire, mode) {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  function part(start, end) {
    const a = html.indexOf(start), b = html.indexOf(end, a + start.length);
    assert.ok(a >= 0 && b > a, start);
    return html.slice(a, b);
  }
  const remotePlayers = new Map(peers.map(({ attachment: { id } }, i) => {
    const angle = i * 2 * Math.PI / peers.length;
    const r = mode === 'fire' ? 1 : 2;
    const position = new Vec(r * Math.cos(angle), 10, r * Math.sin(angle));
    return [id, {
      body: { position, visible: true, rotation: {}, scale: { setScalar() {} },
        stick: { scale: {} }, material: { emissiveIntensity: 0 } },
      targetPos: position.clone(), prevPos: new Vec(), lastStateTime: now(), targetYaw: 0,
      netVel: new Vec(), vel: new Vec(), coatSegs: [], effects: {}, webLine: {}, score: 0,
    }];
  }));
  const grip = new Vec(0, 11, 0);
  const ctx = {
    MULTIPLAYER_URL: 'ws://relay.invalid/ws', Date, performance: { now },
    WebSocket: { OPEN: 1 }, mpSocket: { readyState: 1, send(raw) { wire.push(raw); } },
    myId: sender.attachment.id, myColor: sender.attachment.color, myInitials: 'ABC',
    mpSendTimer: 0, remotePlayers, playerKillCount: 0, gameOver: false, score: 0,
    THREE: { Vector3: Vec }, spidey: { add() {}, rotation: { y: 0 } },
    renderer: { xr: { isPresenting: true } }, xrGripIndexFor: () => 0,
    xrGrips: [{ getWorldPosition(v) { v.copy(grip); } }], grip, cars: [], parkedCars: [],
    stepCoatFor() {}, coatLengthFor() {}, explode() {}, lastLeaderId: null,
    scoreEl: {}, drawBoardRows() {}, leaderboardEl: {}, billboardPanel: { redraw() {} },
    vrWristPanel: { redraw() {} }, drawLeaderboardPanel() {}, drawArmTopPanel() {},
    mirrorBoardsToOverlays() {}, leaderCrown: { position: { set() {} } },
  };
  runInNewContext([
    part('const KNOCK_SPEED =', 'const COMBO_WINDOW ='),
    part('function myEffectActive(', 'const EFFECT_NAMES ='),
    part('function addScore(', 'function spawnScorePopup('),
    part('function broadcastPickup(', 'function stepScorePopups('),
    part('function triggerWorldEffect(', '// Torus extender:'),
    part('function reportPowerKill(', 'function nearestRemoteHit('),
    part('const ARM_SWING_SPEED_THRESH =', 'function stepXR('),
    part('function getLeaderboardEntries()', 'function hexColor('),
    part('function updateLeaderboard()', 'function showLeaderBanner('),
    part('let lastDailyScoreSent =', 'function renderDailyboard('),
    part('const MP_SEND_INTERVAL =', 'function makeRemotePlayerMesh('),
    part('const predictedRemotePos =', '// ------------------------------------------------------------- MAIN LOOP'),
  ].join('\n'), Object.assign(ctx, { activeEffects: mode === 'fire' ? { fire: 30 } : {}, worldEffects: {} }));
  return ctx;
}

async function play(t, mode, fps, count) {
  let clock = 100000;
  const now = () => clock;
  t.mock.method(Date, 'now', now);
  const state = new State(), room = new Room(state), a = await join(room), peers = [];
  for (let i = 0; i < count; i++) peers.push(await join(room));
  for (const socket of [a, ...peers]) socket.take();
  const wire = [], sent = [];
  const ctx = playClient(a, peers, now, wire, mode);
  const p = { pos: new Vec(0, 10, 0), vel: new Vec() };
  async function flush() {
    for (const raw of wire.splice(0)) {
      sent.push(JSON.parse(raw));
      await room.webSocketMessage(a, raw);
    }
  }
  // A 0.6-unit left-hand stroke over 120 ms, late in the first window.
  for (let i = 0; i < fps; i++) {
    const time = i / fps;
    clock = 100000 + Math.floor(time * 1000);
    if (mode === 'swing' || mode === 'dead') {
      ctx.gameOver = mode === 'dead';
      ctx.grip.x = Math.min(0.6, Math.max(0, (time - 0.7) * 5));
      ctx.stepArmSwingPhysics(1 / fps);
    }
    ctx.stepMultiplayer(1 / fps, p);
    if (i === Math.floor(fps * 0.9) && !ctx.gameOver) {
      const amount = ctx.scoreForOrbHeight(10);
      ctx.addScore(amount);
      ctx.broadcastPickup(new Vec(0, 10, 0), amount);
      ctx.triggerWorldEffect('fly');
    }
    await flush();
  }
  // Another board refresh after the limit resets must not be needed to score.
  const stored = () => [...state.storage.values].find(([k]) => k.startsWith('daily:'))?.[1][ctx.myId]?.score;
  const before = stored();
  clock += 1100;
  ctx.updateLeaderboard();
  await flush();
  const events = peers[0].received;
  const countType = (list, type) => list.filter(m => m.type === type).length;
  const summary = list => Object.fromEntries(Object.entries(Object.groupBy(list, m => m.type)).map(([k,v]) => [k,v.length]));
  t.diagnostic(JSON.stringify({ mode, fps, count, framesSent: sent.length, sent: summary(sent),
    received: summary(events), stored: before ?? null, afterRefresh: stored() ?? null }));
  assert.ok(countType(sent, 'state') > 0);
  if (mode === 'dead') {
    assert.equal(countType(sent, 'armpush'), 0);
    assert.ok(events.every(m => m.type === 'state' && !m.alive));
    return;
  }
  assert.equal(before, 20, 'score persisted in the scoring window');
  assert.equal(stored(), 20);
  assert.equal(countType(a.received, 'poweractivated'), 1, 'world effect reaches the collector');
  assert.ok(sent.length <= 60);
  for (const peer of peers) {
    for (const type of ['leader', 'pickup', 'dailyboard', 'poweractivated']) assert.equal(countType(peer.received, type), 1, type);
    assert.equal(countType(peer.received, 'state'), countType(sent, 'state'));
    assert.equal(peer.received.filter(e => e.type === 'state').at(-1).score, 20);
  }
  if (mode === 'swing' || mode === 'fire') {
    const type = mode === 'swing' ? 'armpushed' : 'powerkilled';
    const hits = events.filter(m => m.type === type);
    assert.deepEqual(new Set(hits.map(m => m.victimId)), new Set(peers.map(p => p.attachment.id)));
    if (mode === 'swing') {
      assert.equal(hits.length, count);
      ctx.grip.x -= 5 / fps;
      ctx.stepArmSwingPhysics(1 / fps);
      await flush();
      assert.equal(countType(events, type), 2 * count, 'a later stroke must still work');
    } else assert.equal(hits.length, 2 * count, 'sustained contact can hit again');
  }
}

for (const [mode, fps, count] of [['idle', 60, 31], ['fire', 60, 1], ['fire', 120, 1],
  ['swing', 90, 6], ['dead', 90, 1]]) {
  test(`play traffic: ${mode} at ${fps} fps, remote players = ${count}`, t => play(t, mode, fps, count));
}
