// The game ships as one HTML file. Exercise its inline contracts without
// starting WebGL or importing the CDN-hosted Three.js modules.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { runInNewContext } from 'node:vm';
import test from 'node:test';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const module = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1];
function section(start, end) {
  const from = module.indexOf(start), to = module.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, start);
  return module.slice(from, to);
}

test('the inline game module parses and its browser imports resolve in the import map', () => {
  const parsed = spawnSync(process.execPath, ['--input-type=module', '--check'], { input: module, encoding: 'utf8' });
  assert.equal(parsed.status, 0, parsed.stderr);
  const { imports } = JSON.parse(html.match(/<script type="importmap">([\s\S]*?)<\/script>/)[1]);
  const specifiers = [...module.matchAll(/^import .*? from ['"]([^'"]+)['"]/gm)].map(match => match[1]);
  assert.ok(specifiers.includes('three'));
  for (const specifier of specifiers) {
    assert.ok(Object.keys(imports).some(key => key === specifier || (key.endsWith('/') && specifier.startsWith(key))), specifier);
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
