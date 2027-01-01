// The game ships as one HTML file. Exercise its inline contracts without
// starting WebGL or importing the CDN-hosted Three.js modules.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import vm, { runInNewContext } from 'node:vm';
import test from 'node:test';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const module = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1];
function section(start, end) {
  const from = module.indexOf(start), to = module.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, start);
  return module.slice(from, to);
}

function assertMapped(imports, specifiers) {
  for (const specifier of specifiers) {
    const key = Object.keys(imports).filter(k => k === specifier || (k.endsWith('/') && specifier.startsWith(k)))
      .sort((a, b) => b.length - a.length)[0];
    assert.ok(key, specifier);
    const target = imports[key];
    assert.ok(typeof target === 'string' && /^(?:https?:\/\/|\.{0,2}\/)/.test(target), specifier);
    const url = new URL(target, 'https://game.invalid/');
    if (key.endsWith('/')) {
      assert.ok(url.href.endsWith('/'), specifier);
      assert.ok(new URL(specifier.slice(key.length), url).href.startsWith(url.href), specifier);
    }
  }
}

test('the inline game module parses and static imports have import-map targets', () => {
  const { imports } = JSON.parse(html.match(/<script type="importmap">([\s\S]*?)<\/script>/)[1]);
  // Parse without linking or evaluating any CDN modules. Pass --experimental-vm-modules
  // to the test runner to avoid spawning a separate parser process.
  let specifiers;
  if (vm.SourceTextModule) {
    specifiers = new vm.SourceTextModule(module).dependencySpecifiers;
  } else {
    const parsed = spawnSync(process.execPath, ['--experimental-vm-modules', '-e', `
      const source = require('node:fs').readFileSync(0, 'utf8');
      const mod = new (require('node:vm').SourceTextModule)(source);
      console.log(JSON.stringify(mod.dependencySpecifiers));
    `], { input: module, encoding: 'utf8' });
    if (parsed.error) throw parsed.error;
    assert.equal(parsed.status, 0, parsed.stderr);
    specifiers = JSON.parse(parsed.stdout);
  }
  assert.ok(specifiers.includes('three'));
  assertMapped(imports, specifiers);
});

test('a matching prefix alone cannot resolve a missing or invalid destination', () => {
  for (const destination of [null, '', 'https://cdn.invalid/addons']) {
    assert.throws(() => assertMapped({ 'three/': destination }, ['three/addon.js']), /three\/addon.js/);
  }
});

test('the client port ends turns on the outgoing lane even when a frame overshoots', () => {
  const { beginArc, arcState } = runInNewContext(section('const TURNS =', 'function stepTraffic(') +
    '\n({beginArc, arcState})', { STREET_W: 4.4, LANE_HALF: 0.95 });
  for (const axis of ['NS', 'EW']) for (const dirn of [1, -1]) {
    const ns = axis === 'NS', ix = -22.4, iz = 44.8;
    const c = { axis, dirn, lane: ns ? ix + dirn * 0.95 : iz - dirn * 0.95, turnQ: ns ? iz : ix };
    beginArc(c);
    c.arc.prog = c.arc.r * Math.PI / 2 + 0.15;
    const [x, z] = arcState(c.arc);
    assert.ok(Math.abs(x - (ix + dirn * (ns ? 2.2 : -0.95))) < 1e-8);
    assert.ok(Math.abs(z - (iz - dirn * (ns ? 0.95 : 2.2))) < 1e-8);
  }
});

test('disconnect clears roster-only peers and connection identity before the next handshake', () => {
  const callbacks = {}, retry = [];
  const color = { setHex() {} };
  const ctx = {
    MULTIPLAYER_URL: 'ws://relay.invalid/ws',
    WebSocket: class { addEventListener(name, fn) { callbacks[name] = fn; } },
    knownPlayerIds: new Set(), remotePlayers: new Map(),
    playerCountEl: { style: {} }, playerCountTotalEl: {},
    spidey: { material: { color }, chestMat: { color } }, webLineMat: { color },
    myId: 'old', myColor: 1, lastLeaderId: 'old', lastDailyScoreSent: 42, mpSocket: null,
    refreshMyNameTag() {}, updateLeaderboard() {}, setTimeout(fn) { retry.push(fn); },
  };
  runInNewContext(section('function updatePlayerCount()', 'let mpSocket =') +
    section('function removeRemotePlayer(', 'const predictedRemotePos'), ctx);
  const message = data => callbacks.message({ data: JSON.stringify(data) });
  message(null);
  message({ type: 'state', id: 'guest', color: 123, pos: [], yaw: 0 });
  message({ type: 'join', id: 'guest' });
  assert.equal(ctx.playerCountTotalEl.textContent, 2);
  callbacks.close();
  assert.equal(ctx.playerCountTotalEl.textContent, 1);
  assert.equal(ctx.mpSocket, null);
  assert.equal(ctx.myId, null);
  assert.equal(ctx.lastDailyScoreSent, 0);
  assert.equal(retry.length, 1);
  retry[0]();
  assert.ok(ctx.mpSocket);
});

test('XR web aim uses a sampled gaze pose and current rig rotation, then falls back to head aim', () => {
  const head = {}, orientation = [0, -0.5, 0, Math.sqrt(0.75)];
  class Quaternion {
    set(...values) { this.values = values; }
  }
  class Vector3 {
    rotations = [];
    applyQuaternion(q) { this.rotations.push(q.values); return this; }
    normalize() { return this; }
  }
  const ref = {}, ray = {};
  const frame = {
    getPose(space, refSpace) {
      assert.equal(space, ray);
      assert.equal(refSpace, ref);
      const [x, y, z, w] = orientation;
      return { transform: { orientation: { x, y, z, w } } };
    },
  };
  const xr = { isPresenting: true, getFrame: () => frame, getReferenceSpace: () => ref };
  const rig = { rotation: 0, getWorldQuaternion(q) { q.set(this.rotation); } };
  const gaze = runInNewContext(section('const _gazeQ =', '// ENERGY BLAST: auto-fires') +
    '\n({sampleGaze, gazeDir, webAimDir})', { THREE: { Vector3, Quaternion }, renderer: { xr }, cameraRig: rig, aimDir: () => head });
  assert.equal(gaze.webAimDir(), head);
  gaze.sampleGaze({ inputSources: [{ targetRayMode: 'tracked-pointer' }, { targetRayMode: 'gaze', targetRaySpace: ray }] });
  rig.rotation = Math.PI / 2;
  assert.deepEqual(gaze.webAimDir().rotations, [orientation, [Math.PI / 2]]);
  gaze.sampleGaze({ inputSources: [] });
  assert.equal(gaze.gazeDir(), null);
  assert.equal(gaze.webAimDir(), head);
});

test('turn entry never reverses and a blocked exit keeps the car straight', () => {
  const head = { color: { copy() {} } };
  const cars = [];
  const step = runInNewContext(
    section('const GRID_N =', 'const RAIN_COUNT =') +
    section('function lightPhase(', 'const RED =') +
    section('const TURNS =', '// NOTE on rotation.y') + '\nstepTraffic',
    { cars, nsHeadMat: head, ewHeadMat: head, GREEN: {}, RED: {}, ROADS: [0], EDGE: 100 });
  const mesh = () => ({ rotation: {}, position: { set(x, y, z) { Object.assign(this, { x, y, z }); } } });
  const approach = () => ({ obj: mesh(), axis: 'NS', lane: 0.95, dirn: 1, s: -2.21,
    v: 8, len: 2.2, turnQ: 0, arc: null });
  const blocker = { ...approach(), axis: 'EW', lane: -0.95, s: 3, v: 0, turnQ: null };
  cars.push(approach(), blocker);
  step(0, 0.033);
  assert.equal(cars[0].arc, null);
  assert.ok(cars[0].obj.position.z > -2.2);

  const car = cars[0] = approach();
  blocker.knocked = {};
  let last = car.s;
  for (let i = 0; i < 14; i++) {
    step(i * 0.033, 0.033);
    const z = car.obj.position.z;
    assert.ok(z >= last - 1e-9, 'frame ' + i + ' moved backwards from ' + last + ' to ' + z);
    last = z;
  }
  assert.equal(car.axis, 'EW');
  assert.ok(Math.abs(last + 0.95) < 1e-9);

  // A car already past the stop line can cross the turn entry on all-red.
  // A subsequent green must not rewind it to the missed entry.
  const late = cars[0] = approach();
  step(10.18, 0.033);
  const previous = late.obj.position.z;
  assert.ok(previous > -2.2 && !late.arc);
  step(10.213, 0.033);
  assert.ok(late.obj.position.z > previous, 'late green rewound ' + previous + ' to ' + late.obj.position.z);
  assert.equal(late.arc, null);
  assert.equal(late.turnQ, null);
});

test('a connected player can report a lower new game score after New York midnight', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 6, 2, 3, 59, 59) });
  const sent = [];
  const ctx = {
    Date, MULTIPLAYER_URL: 'ws://relay.invalid/ws', WebSocket: { OPEN: 1 },
    mpSocket: { readyState: 1, send(raw) { sent.push(JSON.parse(raw)); } },
    remotePlayers: new Map(), myId: 'me', myInitials: 'ABC', myColor: 42, lastLeaderId: null, score: 100,
    drawBoardRows() {}, leaderboardEl: {}, billboardPanel: { redraw() {} }, vrWristPanel: { redraw() {} },
    drawLeaderboardPanel() {}, drawArmTopPanel() {}, mirrorBoardsToOverlays() {},
    spidey: { add() {} }, leaderCrown: { position: { set() {} } },
  };
  runInNewContext(section('function getLeaderboardEntries()', 'function hexColor(') +
    section('function updateLeaderboard()', 'function showLeaderBanner(') +
    section('let lastDailyScoreSent =', 'function renderDailyboard('), ctx);
  const daily = () => sent.filter(m => m.type === 'dailyscore').map(m => m.score);
  ctx.updateLeaderboard();
  ctx.score = 0;
  ctx.updateLeaderboard();
  ctx.score = 10;
  ctx.updateLeaderboard();
  assert.deepEqual(daily(), [100]);
  t.mock.timers.tick(1000);
  ctx.updateLeaderboard(); // refreshing unchanged scores must not replay yesterday
  assert.deepEqual(daily(), [100]);
  ctx.score = 20;
  ctx.updateLeaderboard();
  ctx.updateLeaderboard();
  assert.deepEqual(daily(), [100, 20]);
});
