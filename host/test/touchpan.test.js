'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createTouchPan, DELAY_START_MS, DELAY_MAX_MS, DELAY_MIN_MS, HOLD_STILL_MS, KEEPALIVE_MS, IDLE_END_MS, SETTLE_WAIT_MS, SLOP_PX, TAP_HOLD_MS } = require('../touchpan');

// 窗口左上角 (100, 0)，相对坐标 x 乘 640、y 乘 1000 就是窗口里的像素
const BOUNDS = { left: 100, top: 0, width: 641, height: 1001 };
const px = (x, y) => ({ x: 100 + x * 640, y: y * 1000 });

/** 假环境：手动走时间，每 15 毫秒跑一次回放；arrive(at, fn) 安排某个时刻到达的事件 */
function fake({ fail = null } = {}) {
  const env = { t: 0, injects: [], tickFn: null, highRes: 0, logs: [], queue: [] };
  env.pan = createTouchPan({
    inject: (kind, pt) => {
      env.injects.push({ t: env.t, kind, x: pt.x, y: pt.y });
      return (fail && fail(kind)) || 0;
    },
    screen: () => ({ left: 0, top: 0, right: 1919, bottom: 1079 }),
    now: () => env.t,
    every: (fn) => ((env.tickFn = fn), 1),
    stop: () => (env.tickFn = null),
    after: (fn, ms) => {
      const h = { at: env.t + ms, fn };
      env.queue.push(h);
      return h;
    },
    cancel: (h) => {
      const i = env.queue.indexOf(h);
      if (i >= 0) env.queue.splice(i, 1);
    },
    sleep: (ms) => new Promise((r) => env.queue.push({ at: env.t + ms, fn: r })),
    highRes: (on) => (env.highRes += on ? 1 : -1),
    log: (m) => env.logs.push(m),
  });
  env.at = (at, fn) => env.queue.push({ at, fn });
  /** 一毫秒一毫秒走到 until：到点的事件先跑，再按 15 毫秒的节拍回放 */
  env.runTo = (until) => {
    while (env.t < until) {
      env.t += 1;
      env.queue.sort((a, b) => a.at - b.at);
      while (env.queue.length && env.queue[0].at <= env.t) env.queue.shift().fn();
      if (env.t % 15 === 0 && env.tickFn) env.tickFn();
    }
  };
  env.moves = () => env.injects.filter((i) => i.kind === 'move');
  return env;
}

/** 一次拖动：手机上每 16 毫秒一个点，纵向每毫秒 0.001（窗口里 1 像素/毫秒），第 k 个点晚到 late(k) 毫秒 */
function drag(env, { viewer = 'v1', t0 = 100, n = 20, late = () => 0, end = null } = {}) {
  const ts0 = 50000 + t0; // 手机时钟比电脑早 50000 毫秒，一起往前走
  let arriveAt = t0;
  env.at(t0, () => {
    const id = env.pan.begin(viewer, { t: 'ps', x0: 0.5, y0: 0.3, x: 0.5, y: 0.32, ts: ts0 });
    assert.ok(id > 0);
    env.pan.activate(id, { downPt: px(0.5, 0.3), bounds: BOUNDS, dpi: 96 });
  });
  for (let k = 1; k <= n; k++) {
    // 数据通道是有序的：晚到的点会把后面的也压住
    arriveAt = Math.max(arriveAt, t0 + 16 * k + late(k));
    const ev = { t: 'pm', x: 0.5, y: 0.32 + (16 * k) / 1000, ts: ts0 + 16 * k };
    env.at(arriveAt, () => env.pan.sample(viewer, ev));
  }
  if (end) {
    arriveAt = Math.max(arriveAt, t0 + 16 * n + 2 + (end.late || 0));
    const ev = { t: 'pe', x: 0.5, y: 0.32 + (16 * n) / 1000, ts: ts0 + 16 * n + 2, fling: end.fling };
    env.at(arriveAt, () => env.pan.sample(viewer, ev));
  }
  return { ts0, lastY: 0.32 + (16 * n) / 1000 };
}

test('放下触点后马上在拖动方向上多挪一段，挪出触摸容差', () => {
  const env = fake();
  drag(env, { n: 0 });
  env.runTo(101);
  assert.deepEqual(env.injects[0], { t: 100, kind: 'down', x: 420, y: 300 });
  // 现在的位置（y 0.32 = 320）再往下多挪 24 像素
  assert.deepEqual(env.injects[1], { t: 100, kind: 'move', x: 420, y: 320 + SLOP_PX });
  assert.equal(env.highRes, 1);
});

test('多挪的那段随窗口的缩放比例放大', () => {
  const env = fake();
  const id = env.pan.begin('v1', { t: 'ps', x0: 0.5, y0: 0.5, x: 0.5, y: 0.45, ts: 1 });
  env.pan.activate(id, { downPt: px(0.5, 0.5), bounds: BOUNDS, dpi: 144 });
  // 往上拖：多挪的方向也往上，150% 缩放放大一半
  assert.deepEqual(env.injects[1], { t: 0, kind: 'move', x: 420, y: 450 - SLOP_PX * 1.5 });
});

test('按手机时间回放：网络抖动时注入的位置照样和时间成正比', () => {
  // 第 k 个点晚到 0~30 毫秒（固定的伪随机）
  const lates = [0, 25, 3, 30, 8, 0, 28, 12, 1, 29, 5, 22, 0, 30, 9, 2, 27, 14, 6, 30, 0];
  const env = fake();
  // 先拖一次让推迟按抖动调好
  drag(env, { n: 40, late: (k) => lates[k % lates.length], end: { fling: true } });
  env.runTo(1500);
  const delay = (() => {
    const id = env.pan.begin('v1', { t: 'ps', x0: 0.5, y0: 0.3, x: 0.5, y: 0.32, ts: 50000 + env.t });
    const d = env.pan._state().pan.delay;
    env.pan.drop(id);
    return d;
  })();
  // 点隔 16 毫秒、最晚的晚到 30 毫秒：推迟约 16 + 30 + 2
  assert.ok(delay >= 44 && delay <= 50, `推迟 ${delay}`);

  env.injects.length = 0;
  drag(env, { t0: 2000, n: 40, late: (k) => lates[(k * 7) % lates.length], end: { fling: true } });
  env.runTo(3000);
  // 起步之后、松手之前的移动：相邻两次的位移 / 时间差 都约等于 1 像素/毫秒
  const moves = env.moves().filter((m) => m.y > 320 + SLOP_PX && m.y < 320 + SLOP_PX + 600);
  assert.ok(moves.length > 20);
  for (let i = 1; i < moves.length; i++) {
    const v = (moves[i].y - moves[i - 1].y) / (moves[i].t - moves[i - 1].t);
    assert.ok(Math.abs(v - 1) < 0.1, `第 ${i} 段速度 ${v.toFixed(2)}`);
  }
});

test('推迟：刚开始用起步值，没有抖动时是点的间隔加 2 毫秒，抖动大时不超过上限', () => {
  const env = fake();
  let id = env.pan.begin('v1', { t: 'ps', x0: 0.5, y0: 0.3, x: 0.5, y: 0.32, ts: 50000 });
  assert.equal(env.pan._state().pan.delay, DELAY_START_MS);
  env.pan.drop(id);

  drag(env, { n: 40, end: { fling: false } });
  env.runTo(1500);
  id = env.pan.begin('v1', { t: 'ps', x0: 0.5, y0: 0.3, x: 0.5, y: 0.32, ts: 50000 + env.t });
  assert.equal(env.pan._state().pan.delay, 16 + 2);
  assert.ok(16 + 2 >= DELAY_MIN_MS);
  env.pan.drop(id);

  drag(env, { t0: 2000, n: 40, late: (k) => (k % 5 === 0 ? 200 : 0), end: { fling: false } });
  env.runTo(4000);
  env.pan.begin('v1', { t: 'ps', x0: 0.5, y0: 0.3, x: 0.5, y: 0.32, ts: 50000 + env.t });
  assert.equal(env.pan._state().pan.delay, DELAY_MAX_MS);
});

test('甩：回放到松手的时间就在最后的位置抬起', () => {
  const env = fake();
  drag(env, { n: 20, end: { fling: true } });
  env.runTo(1000);
  const last = env.injects[env.injects.length - 1];
  const before = env.injects[env.injects.length - 2];
  assert.equal(last.kind, 'up');
  assert.equal(before.kind, 'move');
  assert.deepEqual([last.x, last.y], [before.x, before.y]);
  // 抬起和最后一次移动之间不停：停了 Claude 就不甩了
  assert.ok(last.t - before.t <= 15, `停了 ${last.t - before.t} 毫秒`);
  assert.equal(env.highRes, 0);
  assert.equal(env.pan._state().pan, null);
});

test('甩：最后一步在轨迹到达松手位置的那一刻注入，速度和前面一样', () => {
  // 换几种节拍和轨迹的相位，最后一步的速度都约等于 1 像素/毫秒
  for (const t0 of [100, 103, 107, 111]) {
    const env = fake();
    drag(env, { t0, n: 20, end: { fling: true } });
    env.runTo(t0 + 1000);
    const up = env.injects[env.injects.length - 1];
    const moves = env.moves();
    const a = moves[moves.length - 2];
    const b = moves[moves.length - 1];
    assert.equal(up.kind, 'up');
    assert.equal(up.t, b.t, '最后一步之后马上抬起');
    const v = (b.y - a.y) / (b.t - a.t);
    assert.ok(Math.abs(v - 1) < 0.15, `相位 ${t0}：最后一步 ${b.y - a.y} 像素 / ${b.t - a.t} 毫秒`);
  }
});

test('不甩：原地停够 100 毫秒再抬起', () => {
  const env = fake();
  drag(env, { n: 20, end: { fling: false } });
  env.runTo(1000);
  const up = env.injects.findIndex((i) => i.kind === 'up');
  const lastMove = env.moves().filter((m) => m.t < env.injects[up].t).pop();
  const lastChange = env.injects.slice(0, up).filter((i) => i.kind === 'move' && (i.y !== lastMove.y || i.x !== lastMove.x)).pop();
  // 最后一次真正挪动位置之后至少过了 100 毫秒
  const movedAt = env.moves().find((m) => m.y === lastMove.y).t;
  assert.ok(env.injects[up].t - movedAt >= HOLD_STILL_MS, `只停了 ${env.injects[up].t - movedAt}`);
  assert.ok(!lastChange || lastChange.t <= movedAt);
  assert.deepEqual([env.injects[up].x, env.injects[up].y], [lastMove.x, lastMove.y]);
});

test('按着不动：每 100 毫秒原地报告一次，不让系统取消触点', () => {
  const env = fake();
  drag(env, { n: 5 });
  env.runTo(1200);
  const tail = env.moves().filter((m) => m.t > 400);
  assert.ok(tail.length >= 7, `只报告了 ${tail.length} 次`);
  for (let i = 1; i < tail.length; i++) {
    assert.equal(tail[i].y, tail[0].y);
    assert.ok(tail[i].t - tail[i - 1].t <= KEEPALIVE_MS + 15);
  }
  assert.ok(!env.injects.some((i) => i.kind === 'up'));
});

test('15 秒没有新事件当作松手，不甩', () => {
  const env = fake();
  drag(env, { n: 5 });
  env.runTo(100 + 5 * 16 + IDLE_END_MS + HOLD_STILL_MS + 100);
  assert.ok(env.injects.some((i) => i.kind === 'up'));
  assert.ok(env.logs.some((l) => l.includes('当作松手')));
  assert.equal(env.pan._state().pan, null);
});

test('别的控制端的 pm 不接；没在拖时的 pm 也不接', () => {
  const env = fake();
  assert.equal(env.pan.sample('v1', { t: 'pm', x: 0.5, y: 0.5, ts: 1 }), false);
  env.pan.begin('v1', { t: 'ps', x0: 0.5, y0: 0.3, x: 0.5, y: 0.32, ts: 0 });
  assert.equal(env.pan.sample('v2', { t: 'pm', x: 0.5, y: 0.5, ts: 16 }), false);
  assert.equal(env.pan.sample('v1', { t: 'pm', x: 0.5, y: 0.5, ts: 16 }), true);
  assert.equal(env.pan.sample('v1', { t: 'pm', x: 'a', y: 0.5, ts: 32 }), false);
});

test('另一个控制端开始拖：前一根手指马上抬起', () => {
  const env = fake();
  drag(env, { n: 5 });
  env.runTo(300);
  env.pan.begin('v2', { t: 'ps', x0: 0.5, y0: 0.3, x: 0.5, y: 0.32, ts: 0 });
  assert.equal(env.injects[env.injects.length - 1].kind, 'up');
  assert.equal(env.pan._state().pan.viewerId, 'v2');
});

test('ps 没能放下（被挡、切不到前台）：drop 后 activate 返回 gone，后面的 pm 不接', () => {
  const env = fake();
  const id = env.pan.begin('v1', { t: 'ps', x0: 0.5, y0: 0.3, x: 0.5, y: 0.32, ts: 0 });
  env.pan.drop(id);
  assert.equal(env.pan.activate(id, { downPt: px(0.5, 0.3), bounds: BOUNDS }), 'gone');
  assert.equal(env.pan.sample('v1', { t: 'pm', x: 0.5, y: 0.5, ts: 16 }), false);
  assert.equal(env.injects.length, 0);
});

test('同一个控制端连着两次 ps：前一次的 activate 返回 gone，不会放下后一次', () => {
  const env = fake();
  const a = env.pan.begin('v1', { t: 'ps', x0: 0.5, y0: 0.3, x: 0.5, y: 0.32, ts: 0 });
  const b = env.pan.begin('v1', { t: 'ps', x0: 0.2, y0: 0.6, x: 0.2, y: 0.62, ts: 5 });
  assert.notEqual(a, b);
  assert.equal(env.pan.activate(a, { downPt: px(0.5, 0.3), bounds: BOUNDS }), 'gone');
  env.pan.drop(a); // 也不会丢掉后一次
  assert.equal(env.pan._state().pan.state, 'pending');
  assert.equal(env.pan.activate(b, { downPt: px(0.2, 0.6), bounds: BOUNDS }), null);
  assert.equal(env.injects.length, 2);
  assert.equal(env.injects[0].kind, 'down');
});

test('不认的 ps 返回 0', () => {
  const env = fake();
  assert.equal(env.pan.begin('v1', { t: 'ps', x0: 0.5, y0: 0.3, x: 0.5, ts: 0 }), 0);
  assert.equal(env.pan._state().pan, null);
});

test('放下触点失败：返回 failed，不留下状态', () => {
  const env = fake({ fail: (kind) => (kind === 'down' ? 87 : 0) });
  const id = env.pan.begin('v1', { t: 'ps', x0: 0.5, y0: 0.3, x: 0.5, y: 0.32, ts: 0 });
  assert.equal(env.pan.activate(id, { downPt: px(0.5, 0.3), bounds: BOUNDS }), 'failed');
  assert.equal(env.pan._state().pan, null);
  assert.equal(env.highRes, 0);
});

test('移动注入失败（触点被系统取消了）：结束这次拖动', () => {
  let n = 0;
  const env = fake({ fail: (kind) => (kind === 'move' && ++n > 3 ? 1460 : 0) });
  drag(env, { n: 20 });
  env.runTo(600);
  assert.equal(env.pan._state().pan, null);
  assert.equal(env.highRes, 0);
});

test('release：正在拖的马上抬起', () => {
  const env = fake();
  drag(env, { n: 20 });
  env.runTo(200);
  env.pan.release('v1');
  assert.equal(env.injects[env.injects.length - 1].kind, 'up');
  assert.equal(env.pan._state().pan, null);
  assert.equal(env.highRes, 0);
});

test('settled：等抬起后再往下走；300 毫秒还没结束就马上抬起', async () => {
  const env = fake();
  drag(env, { n: 10, end: { fling: false } });
  env.runTo(150);
  let done = false;
  env.pan.settled('v1').then(() => (done = true));
  env.runTo(260);
  await Promise.resolve();
  assert.equal(done, false);
  env.runTo(700);
  await new Promise((r) => setImmediate(r));
  assert.equal(done, true);
  assert.ok(env.injects.some((i) => i.kind === 'up'));

  // 一直不松手：最多等 300 毫秒
  const env2 = fake();
  drag(env2, { n: 5 });
  env2.runTo(200);
  let done2 = false;
  env2.pan.settled('v1').then(() => (done2 = true));
  env2.runTo(200 + SETTLE_WAIT_MS + 1);
  await new Promise((r) => setImmediate(r));
  assert.equal(done2, true);
  assert.equal(env2.injects[env2.injects.length - 1].kind, 'up');
  assert.equal(env2.pan._state().pan, null);
});

test('轻点：先抬起正在拖的手指，按下 30 毫秒后原地抬起', async () => {
  const env = fake();
  drag(env, { n: 5 });
  env.runTo(200);
  const p = env.pan.tap({ x: 500, y: 600 });
  // tap 同步地先抬起拖着的手指、再按下
  const upAt = env.injects.length - 2;
  assert.equal(env.injects[upAt].kind, 'up');
  env.runTo(200 + TAP_HOLD_MS);
  assert.equal(await p, true);
  const [down, up] = env.injects.slice(upAt + 1);
  assert.deepEqual(down, { t: 200, kind: 'down', x: 500, y: 600 });
  assert.deepEqual(up, { t: 200 + TAP_HOLD_MS, kind: 'up', x: 500, y: 600 });
});

test('手指停着没报告、过一会儿再动：停着的那段不动，最后 16 毫秒才挪过去', () => {
  const env = fake();
  // 起步时 y 0.32，16 毫秒后 0.336，然后 300 毫秒没有点（手指停着），再到 0.4
  const id = env.pan.begin('v1', { t: 'ps', x0: 0.5, y0: 0.3, x: 0.5, y: 0.32, ts: 50000 });
  env.pan.activate(id, { downPt: px(0.5, 0.3), bounds: BOUNDS });
  env.at(16, () => env.pan.sample('v1', { t: 'pm', x: 0.5, y: 0.336, ts: 50016 }));
  env.at(316, () => env.pan.sample('v1', { t: 'pm', x: 0.5, y: 0.4, ts: 50316 }));
  env.runTo(600);
  const delay = DELAY_START_MS;
  // 回放到手机时间 50016～50300 之间（电脑时间 16+推迟 ～ 300+推迟）一直停在 0.336
  const still = env.moves().filter((m) => m.t >= 16 + delay + 15 && m.t <= 300 + delay);
  assert.ok(still.length > 0);
  for (const m of still) assert.equal(m.y, 336 + SLOP_PX);
  // 之后才挪到 0.4
  assert.equal(env.moves().pop().y, 400 + SLOP_PX);
});

test('拖到屏幕外的位置贴着屏幕边', () => {
  const env = fake();
  const id = env.pan.begin('v1', { t: 'ps', x0: 0.5, y0: 0.9, x: 0.5, y: 0.95, ts: 0 });
  env.pan.activate(id, { downPt: px(0.5, 0.9), bounds: BOUNDS });
  env.pan.sample('v1', { t: 'pm', x: 0.5, y: 1.4, ts: 16 });
  env.t = 200;
  env.runTo(400);
  assert.ok(env.moves().every((m) => m.y <= 1079));
  assert.equal(env.moves().pop().y, 1079);
});
