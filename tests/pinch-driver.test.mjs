import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const html = read('../index.html');
const hands = read('iwer-hands.mjs');

function between(source, first, after) {
  const start = source.indexOf(first);
  const end = source.indexOf(after, start);
  assert.ok(start >= 0 && end > start, 'missing source marker: ' + first);
  return source.slice(start, end);
}

// Run the actual plans and checks too. Supply only the page APIs this block uses.
const runChecks = new Function('page', 'process', 'check', 'window', 'performance', 'setTimeout', 'clearTimeout',
  'return (async () => {\n' + between(hands, '// Round 28: two right-pinch', '// Regression: controllers') + '})();');

function loadApp(source, renderer, performance) {
  const state = between(source, 'let xrWebHeld =', 'const xrKeys =');
  const input = between(source, 'function stepXR(dt)', '  // THIRD-PERSON-ONLY LEFT-STICK SWAP');
  return new Function('renderer', 'performance', `
    let yaw = 0, cameraMode = 'first';
    function sampleGaze() {}
    ${state}
    ${input}
    }
    return { renderer, stepXR, get yaw() { return yaw; }, get xrWebHeld() { return xrWebHeld; } };
  `)(renderer, performance);
}

async function simulate(period, { source = html, gap = 240, stale = false, dropout = false,
  end = false, stall = false, sample, delay = () => 0, alterResult } = {}) {
  let now = 0, tick, timer, endAt, down = false, frame = 0;
  const performance = { now: () => now };
  const hand = handedness => ({ handedness, hand: {}, targetRayMode: 'tracked-pointer',
    gamepad: { buttons: [{ pressed: false }], axes: [] } });
  const left = hand('left'), right = hand('right');
  const session = Object.assign(new EventTarget(), {
    inputSources: [left, right],
    requestAnimationFrame(fn) { tick = fn; },
    cancelAnimationFrame() { tick = undefined; },
  });
  const app = loadApp(source, { xr: { getSession: () => session } }, performance);
  if (stale) {
    right.gamepad.buttons[0].pressed = true;
    app.stepXR(0);
  }
  const writes = [], edges = [], checks = [], plans = [];
  const window = { __sw: app, xrDevice: { hands: { right: {
    updatePinchValue(value) { down = !!value; writes.push([frame, value]); },
  } } } };
  const page = {
    waitForTimeout: async ms => { now += ms; },
    async evaluate(driver, args) {
      endAt = args.endAt;
      const result = await driver(args);
      plans.push({ ...result, edges: edges.splice(0), down, held: app.xrWebHeld });
      return alterResult ? alterResult(result) : result;
    },
  };
  const check = (name, ok, detail) => checks.push({ name, ok, detail });
  let done = false, error;
  runChecks(page, { env: { ABOUT_FACE_GAP_MS: String(gap) } }, check, window, performance,
    (fn, ms) => { timer = fn; assert.equal(ms, endAt + 10000); },
    () => { timer = undefined; })
    .catch(e => { error = e; }).finally(() => { done = true; });

  // Input written on one XR frame becomes visible on the next. The app
  // samples first. Record transitions independently of the driver's count.
  const intervals = [period].flat();
  while (!done && tick && frame < 500) {
    now += intervals[frame++ % intervals.length];
    if (down && (end || stall)) {
      if (end) session.dispatchEvent(new Event('end'));
      else timer?.();
    } else {
      // Lose tracking briefly during the first hold, then drop the second press.
      session.inputSources = dropout && writes.length === 1 && frame === writes[0][0] + 2 ? [left] : [left, right];
      right.gamepad.buttons[0].pressed = down && !(dropout && writes.length === 3);
      sample?.({ frame, right, session, writes });
      if (right.gamepad.buttons[0].pressed && !app.xrWebHeld) edges.push(now);
      app.stepXR(0);
      const callback = tick;
      tick = undefined;
      const lag = delay(frame);
      now += lag;
      callback();
      now -= lag;
    }
    await setImmediate();
  }
  assert.ok(done, 'driver left a pending promise');
  assert.equal(tick, undefined, 'cancel the pending frame');
  assert.equal(down, false, 'release the hand on exit');
  if (error) throw error;
  return { plans, checks, writes };
}

const inclusive = html.replace('xrRightPinchLastStart < 400', 'xrRightPinchLastStart <= 400');

test('a release must not supply the turn', async () => {
  const source = html.replace('rightPinchNow && !xrRightPinchPrev', '!rightPinchNow && xrRightPinchPrev');
  const { checks } = await simulate(16, { source });
  assert.deepEqual(checks.map(c => c.ok), [true, false, true]);
});

test('a turn on the first press cannot supply the turn', async () => {
  const source = html.replace('nowMs - xrRightPinchLastStart < 400', 'nowMs - xrRightPinchLastStart >= 400');
  const { checks } = await simulate(16, { source });
  assert.deepEqual(checks.map(c => c.ok), [true, false, false]);
});

test('a bounce during hold one cannot replace press two', async () => {
  await assert.rejects(simulate(8, { sample({ frame, right, writes }) {
    if (frame === writes[0]?.[0] + 14 || writes.length === 3) right.gamepad.buttons[0].pressed = false;
  } }), /unexpected.*pinch/i);
});

test('a start before the second command cannot count', async () => {
  await assert.rejects(simulate(16, { sample({ frame, right, writes }) {
    if (frame === writes[0]?.[0] + 14) right.gamepad.buttons[0].pressed = true;
  } }), /unexpected.*pinch/i);
});

test('an idle right controller cannot hide a hand start', async () => {
  const { plans, checks } = await simulate([100, 100, 100, 100, 100, 100, 50, 100, 250, ...Array(30).fill(200)], {
    source: inclusive, sample({ frame, session }) {
      if (frame === 6) session.inputSources.unshift({ handedness: 'right',
        gamepad: { buttons: [{ pressed: false }], axes: [0, 0] } });
    },
  });
  assert.deepEqual(plans[0].startTimes, [100, 500]);
  assert.equal(checks[0].ok, false);
});

test('combine pinch sources even when the first hand is idle', async () => {
  const { checks } = await simulate(16, { sample({ session }) {
    session.inputSources.unshift({ handedness: 'right', hand: {},
      gamepad: { buttons: [{ pressed: false }], axes: [] } });
  } });
  assert.ok(checks.every(c => c.ok));
});

test('a slow next frame can complete a valid pair', async () => {
  const { plans, checks } = await simulate([160,160,160,160,160,80,160,160]);
  assert.deepEqual(plans[0].startTimes, [160, 400]);
  assert.ok(checks.every(c => c.ok));
});

test('a late first sample cannot pass an inclusive 400 ms window', async () => {
  const { plans, checks } = await simulate(200, { source: inclusive, delay: frame => frame === 4 ? 1 : 0 });
  assert.equal(plans[0].startTimes[1] - plans[0].startTimes[0], 399);
  assert.equal(checks[0].ok, false);
});

test('retry a borderline reading on a working app', async () => {
  const { plans, checks } = await simulate([...Array(7).fill(199.5), ...Array(120).fill(16)],
    { delay: frame => frame === 7 ? 1 : 0 });
  assert.equal(plans[0].startTimes[1] - plans[0].startTimes[0], 400);
  assert.ok(checks.every(c => c.ok));
});

test('use the original Chrome fallback and honor overrides', () => {
  const options = between(hands, 'executablePath:', '  headless');
  const path = new Function('process', 'return ({' + options + '}).executablePath');
  for (const platform of ['darwin', 'win32']) {
    const chrome = platform === 'win32' ? 'D:\\Chrome Test\\chrome.exe' : '/Applications/Test Chrome';
    assert.equal(path({ platform, env: { CHROME_PATH: chrome } }), chrome);
    assert.equal(path({ platform, env: {} }), '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  }
});

test('a missing final release fails even when the plan runs late', async () => {
  await assert.rejects(simulate(300, { sample({ right, writes }) {
    if (writes.length === 4) right.gamepad.buttons[0].pressed = true;
  } }), /unexpected.*pinch/i);
});

test('wait for web release after the last pinch clears', async () => {
  const { plans } = await simulate(300, { sample({ frame, session }) {
    if (frame === 7) session.inputSources.push({ handedness: 'right',
      gamepad: { buttons: [{ pressed: true }], axes: [0, 0] } });
  } });
  assert.equal(plans[0].held, false);
  assert.equal(plans[0].frames, 8);
});

test('keep fractional start times', async () => {
  const { plans } = await simulate(90.25);
  assert.deepEqual(plans[0].startTimes, [90.25, 361]);
});

for (const count of [1, 2]) {
  test('check the reported count for ' + count + ' presses', async () => {
    const { checks } = await simulate(16, { alterResult(result) {
      if (result.starts === count) result.starts = 0;
      return result;
    } });
    assert.equal(checks[count === 1 ? 2 : 0].ok, false);
  });
}

test('a reported 99 ms pair cannot rule out a short window', async () => {
  const { checks } = await simulate(16, { alterResult(result) {
    if (result.starts === 2) result.startTimes = [16, 115];
    return result;
  } });
  assert.equal(checks[0].ok, false);
});

const compressed = [200, 200, 200, 220, 20, 20, 20, 20, 20];
const periods = [8, 16, 90, 160, 300, [90, 160, 105, 145, 85],
  [160, 160, 230, 170, 150], [160, 160, 40, 40], compressed];
for (const period of periods) {
  test(`XR frames ${period} ms`, async () => {
    const { plans, checks, writes } = await simulate(period);
    const retry = period === compressed;
    assert.equal(plans.length, retry ? 3 : 2);
    if (retry) assert.deepEqual(plans[0].startTimes, [220, 260]);
    const [dbl, single] = plans.slice(-2);
    for (const plan of plans) {
      assert.equal(plan.down || plan.held, false, 'release must reach stepXR before completion');
      assert.equal(plan.starts, plan.edges.length);
      assert.deepEqual(plan.startTimes.map(t => t - plan.startTimes[0]), plan.edges.map(t => t - plan.edges[0]));
    }
    assert.equal(dbl.edges.length, 2);
    assert.equal(single.edges.length, 1);
    const changes = writes.filter(([, value], i) => value !== (writes[i - 1]?.[1] ?? 0));
    const expected = retry ? [1, 0, 1, 0, 1, 0, 1, 0, 1, 0] : [1, 0, 1, 0, 1, 0];
    assert.deepEqual(changes.map(([, value]) => value), expected);
    assert.equal(new Set(changes.map(([frame]) => frame)).size, expected.length);
    const gap = dbl.edges[1] - dbl.edges[0];
    assert.ok(gap >= 100, 'default gesture must distinguish the 100 ms mutant');
    const inside = gap < 400;
    assert.equal(checks[0].ok, inside, `gesture verdict for ${gap} ms`);
    assert.equal(checks[1].ok, inside, `turn verdict for ${gap} ms`);
    assert.ok(checks[2].ok);
  });
}

test('a turn cannot excuse an out-of-window gesture', async () => {
  const { plans, checks } = await simulate(200, { source: html.replace('xrRightPinchLastStart < 400', 'xrRightPinchLastStart < 700') });
  assert.equal(plans[0].edges[1] - plans[0].edges[0], 400);
  assert.equal(checks[0].ok, false);
  assert.equal(checks[1].ok, true);
});

test('a previous held right pinch cannot supply a start or turn', async () => {
  const { plans, checks } = await simulate(16, { stale: true });
  assert.ok(plans[0].edges[0] > 400);
  assert.equal(plans[0].yaw0, 0);
  assert.ok(checks.every(c => c.ok));
});

test('tracking loss cannot split one hold into two starts', async () => {
  await assert.rejects(simulate(16, { dropout: true }), /right.*missing/i);
});

test('500 ms control cannot compress into a passing double', async () => {
  const { plans, checks } = await simulate([300, 80, 80, 80, 80, 80], { gap: 500 });
  const [first, second] = plans[0].edges;
  assert.ok(second - first >= 400, `actual gap ${second - first}`);
  assert.deepEqual(checks.map(c => c.ok), [true, false, true]);
});

for (const cause of ['end', 'stall']) {
  test('session ' + cause, async () => {
    await assert.rejects(simulate(16, { [cause]: true }), /session ended|timed out/i);
  });
}

// Apply the same one-hunk patches a browser tester can apply separately.
for (const name of ['short-window', 'left-hand', 'single-pinch', 'quarter-turn', 'stuck-edge']) {
  test('reject ' + name, async () => {
    const lines = read('mutations/' + name + '.diff').trimEnd().split('\n').slice(3);
    const side = sign => lines.filter(l => l.startsWith(' ') || l.startsWith(sign)).map(l => l.slice(1)).join('\n');
    const before = side('-');
    assert.equal(html.split(before).length, 2);
    const source = html.replace(before, side('+'));
    const { checks } = await simulate(16, { source });
    assert.ok(checks[0].ok);
    assert.equal(checks[1].ok, false);
    assert.equal(checks[2].ok, name !== 'single-pinch');
  });
}
