'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHitPoint, RAISE_WAIT_MS } = require('../hitpoint');

const TARGET = 20; // 手机在看的会话窗口
const MENU = 21; // 它弹出的菜单
const HOST = 30; // 被控端自己的窗口：普通窗口，不抢前台地落到了目标上面
const PINNED = 40; // 置顶的窗口，提不到它上面

/**
 * 假桌面：order 是屏幕上那一点的窗口从上到下的顺序。raiseToTop 是异步的，raiseAfter 毫秒后目标才真的上来
 * （越不过置顶的窗口）；raise = false 是没有这个函数的平台（macOS）；raiseOk = false 是命令发不出去
 */
function fake({ order = [TARGET], front = TARGET, raise = true, raiseOk = true, raiseAfter = 30, bounds = true } = {}) {
  const env = { t: 0, order: [...order], front, raises: 0, logs: [], bounds, pendingRaise: null, onSleep: null };
  const land = () => {
    if (env.pendingRaise == null || env.t < env.pendingRaise) return;
    env.pendingRaise = null;
    const rest = env.order.filter((h) => h !== TARGET);
    const pinned = rest.filter((h) => h === PINNED);
    env.order = [...pinned, TARGET, ...rest.filter((h) => h !== PINNED)];
  };
  env.native = {
    toScreen: (hwnd, x, y) => (env.bounds ? { x: Math.round(x * 1000), y: Math.round(y * 1000) } : null),
    rootWindowAt: () => env.order[0] || 0,
    pointHitsWindow: (pt, hwnd) => env.order[0] === hwnd || (env.order[0] === MENU && hwnd === TARGET),
    isFront: (hwnd) => env.front === hwnd,
    windowTitle: (h) => ({ [HOST]: 'RemoteClaude 被控端', [PINNED]: '置顶的工具' })[h] || '',
    windowExeName: (h) => ({ [HOST]: 'remoteclaude host.exe', [PINNED]: 'tool.exe' })[h] || '',
  };
  if (raise) {
    env.native.raiseToTop = (hwnd) => {
      assert.equal(hwnd, TARGET);
      env.raises += 1;
      if (!raiseOk) return false;
      env.pendingRaise = env.t + raiseAfter;
      return true;
    };
  }
  env.hit = createHitPoint({
    native: env.native,
    sleep: async (ms) => {
      env.t += ms;
      land();
      if (env.onSleep) env.onSleep();
    },
    log: (m) => env.logs.push(m),
    now: () => env.t,
  });
  return env;
}

test('落点最上层就是目标窗口：直接给坐标，不提、不等', async () => {
  const env = fake();
  assert.deepEqual(await env.hit.resolve(TARGET, 0.5, 0.25), { pt: { x: 500, y: 250 } });
  assert.equal(env.raises, 0);
  assert.equal(env.t, 0);
  assert.deepEqual(env.logs, []);
});

test('最上层是目标弹出的菜单：也算，不提', async () => {
  const env = fake({ order: [MENU, TARGET] });
  assert.deepEqual(await env.hit.resolve(TARGET, 0.1, 0.1), { pt: { x: 100, y: 100 } });
  assert.equal(env.raises, 0);
});

test('目标在前台、落点却被普通窗口盖着：把目标提到最上面，核对过了再给坐标', async () => {
  // 0.9.39 的现场：挪开管理员窗口以后，被控端自己的窗口最后才还原，落在刚切到前台的会话窗口上面
  const env = fake({ order: [HOST, TARGET] });
  assert.deepEqual(await env.hit.resolve(TARGET, 0.5, 0.5), { pt: { x: 500, y: 500 } });
  assert.equal(env.raises, 1);
  assert.deepEqual(env.order, [TARGET, HOST]);
  assert.ok(env.t > 0 && env.t <= RAISE_WAIT_MS);
  assert.equal(env.logs.length, 1);
  assert.match(env.logs[0], /落点却被「RemoteClaude 被控端」（remoteclaude host\.exe）盖着：把会话窗口提到了最上面/);
  // 之后不用再提
  assert.deepEqual(await env.hit.resolve(TARGET, 0.5, 0.5), { pt: { x: 500, y: 500 } });
  assert.equal(env.raises, 1);
});

test('被置顶的窗口盖着：提了也上不去，等 0.2 秒后回 covered，不给坐标', async () => {
  const env = fake({ order: [PINNED, TARGET] });
  assert.deepEqual(await env.hit.resolve(TARGET, 0.5, 0.5), { error: 'covered' });
  assert.equal(env.raises, 1);
  assert.ok(env.t >= RAISE_WAIT_MS && env.t < RAISE_WAIT_MS + 50, `等了 ${env.t} 毫秒`);
  assert.equal(env.logs.length, 1);
  assert.match(env.logs[0], /落点被「置顶的工具」（tool\.exe）挡着，提到最上面也没用/);
});

test('提上来得慢、过了 0.2 秒才上来：这次不注入（下一次点就过了）', async () => {
  const env = fake({ order: [HOST, TARGET], raiseAfter: RAISE_WAIT_MS + 100 });
  assert.deepEqual(await env.hit.resolve(TARGET, 0.5, 0.5), { error: 'covered' });
  env.t += 200;
  assert.deepEqual(await env.hit.resolve(TARGET, 0.5, 0.5), { error: 'covered' }, '窗口还没上来，这次又提了一次');
  assert.equal(env.raises, 2);
});

test('等的这一会儿目标不在前台了：回 front-failed，不给坐标', async () => {
  const env = fake({ order: [HOST, TARGET] });
  env.onSleep = () => {
    env.front = HOST;
  };
  assert.deepEqual(await env.hit.resolve(TARGET, 0.5, 0.5), { error: 'front-failed' });
});

test('提上来了、前台却换了：照样不给坐标（核对一条不少）', async () => {
  const env = fake({ order: [HOST, TARGET], raiseAfter: 10 });
  env.onSleep = () => {
    env.front = 0;
  };
  assert.deepEqual(env.order, [HOST, TARGET]);
  assert.deepEqual(await env.hit.resolve(TARGET, 0.5, 0.5), { error: 'front-failed' });
  assert.deepEqual(env.order, [TARGET, HOST], '窗口是上来了');
});

test('没有 raiseToTop 的平台（macOS）：只核对，被盖着就回 covered，和以前一样', async () => {
  const env = fake({ order: [HOST, TARGET], raise: false });
  assert.deepEqual(await env.hit.resolve(TARGET, 0.5, 0.5), { error: 'covered' });
  assert.equal(env.t, 0);
});

test('提的命令发不出去：回 covered', async () => {
  const env = fake({ order: [HOST, TARGET], raiseOk: false });
  assert.deepEqual(await env.hit.resolve(TARGET, 0.5, 0.5), { error: 'covered' });
  assert.equal(env.raises, 1);
  assert.equal(env.t, 0);
});

test('窗口取不到位置（还原到一半）：等一会儿，取到了、核对过了才给坐标；一直取不到回 covered', async () => {
  const env = fake({ bounds: false });
  let sleeps = 0;
  env.onSleep = () => {
    sleeps += 1;
    if (sleeps === 2) env.bounds = true;
  };
  assert.deepEqual(await env.hit.resolve(TARGET, 0.5, 0.5), { pt: { x: 500, y: 500 } });
  const env2 = fake({ bounds: false });
  assert.deepEqual(await env2.hit.resolve(TARGET, 0.5, 0.5), { error: 'covered' });
  assert.match(env2.logs[0], /落点被屏幕外挡着/);
});

test('同一个窗口盖着，日志一分钟一条', async () => {
  const env = fake({ order: [PINNED, TARGET] });
  await env.hit.resolve(TARGET, 0.5, 0.5);
  await env.hit.resolve(TARGET, 0.4, 0.4);
  assert.equal(env.logs.length, 1);
  env.t += 60000;
  await env.hit.resolve(TARGET, 0.5, 0.5);
  assert.equal(env.logs.length, 2);
});
