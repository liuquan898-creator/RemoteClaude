'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createScreenGuard, STATUS_ON, STATUS_OFF, STATUS_NOT_RUNNING } = require('../screenguard');

/**
 * 假的 ScreenCheat：state 是 1 开着、0 关着、2 没在运行，--on/--off 改它；
 * 记下每次运行的参数。定时器手动触发
 */
function fake({ state = STATUS_ON, present = true, covered = [] } = {}) {
  const env = { state, runs: [], launched: [], marker: false, timers: [], logs: [], t: 0, covered };
  env.guard = createScreenGuard({
    present: () => present,
    run: async (args) => {
      env.runs.push(args.join(' '));
      if (args[0] === '--status') return env.state;
      if (args[0] === '--off') {
        if (env.state === STATUS_NOT_RUNNING) return 1;
        env.state = STATUS_OFF;
        return 0;
      }
      if (args[0] === '--on') {
        env.state = STATUS_ON;
        return 0;
      }
      return 1;
    },
    launch: (args) => env.launched.push(args.join(' ')),
    coveredDevices: () => env.covered,
    marker: {
      exists: () => env.marker,
      write: () => (env.marker = true),
      remove: () => (env.marker = false),
    },
    log: (m) => env.logs.push(m),
    now: () => env.t,
    setTimer: (fn, ms) => {
      const t = { fn, ms, cleared: false };
      env.timers.push(t);
      return t;
    },
    clearTimer: (t) => {
      t.cleared = true;
    },
  });
  env.fire = async () => {
    const live = env.timers.filter((t) => !t.cleared);
    env.timers = [];
    for (const t of live) t.fn();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
  };
  return env;
}

test('没装 ScreenCheat：什么都不盖、什么都不运行', async () => {
  const env = fake({ present: false });
  assert.equal(await env.guard.guarded('\\\\.\\DISPLAY1', true), false);
  assert.equal(await env.guard.suspend(), true);
  assert.deepEqual(env.runs, []);
});

test('开着、遮挡范围是全部：每块屏都算盖着；关着就都不算', async () => {
  const env = fake();
  assert.equal(await env.guard.guarded('\\\\.\\DISPLAY2', true), true);
  env.state = STATUS_OFF;
  assert.equal(await env.guard.guarded('\\\\.\\DISPLAY2', true), false);
  env.state = STATUS_NOT_RUNNING;
  assert.equal(await env.guard.guarded('\\\\.\\DISPLAY2', true), false);
});

test('只盖了几块屏：没盖的屏不用关防录屏（设备名不分大小写）', async () => {
  const env = fake({ covered: ['\\\\.\\display1'] });
  assert.equal(await env.guard.guarded('\\\\.\\DISPLAY1', true), true);
  assert.equal(await env.guard.guarded('\\\\.\\DISPLAY3', true), false);
});

test('状态 1.5 秒内直接用缓存，fresh 时重新问', async () => {
  const env = fake();
  await env.guard.guarded('\\\\.\\DISPLAY1', false);
  await env.guard.guarded('\\\\.\\DISPLAY1', false);
  assert.deepEqual(env.runs, ['--status']);
  await env.guard.guarded('\\\\.\\DISPLAY1', true);
  assert.equal(env.runs.length, 2);
  env.t = 2000;
  await env.guard.guarded('\\\\.\\DISPLAY1', false);
  assert.equal(env.runs.length, 3);
});

test('确认后关掉、记下标记；没人看了等一会儿再打开，标记删掉', async () => {
  const env = fake();
  assert.equal(await env.guard.suspend(), true);
  assert.equal(env.state, STATUS_OFF);
  assert.equal(env.marker, true);
  assert.equal(env.guard.ours, true);
  env.guard.view('v1', true);
  env.guard.view('v1', false);
  assert.equal(env.timers.length, 1);
  assert.equal(env.state, STATUS_OFF); // 还在等
  await env.fire();
  assert.equal(env.state, STATUS_ON);
  assert.equal(env.marker, false);
  assert.equal(env.guard.ours, false);
});

test('等着打开的时候又有人来看：不打开', async () => {
  const env = fake();
  await env.guard.suspend();
  env.guard.view('v1', true);
  env.guard.view('v1', false);
  env.guard.view('v2', true);
  await env.fire();
  assert.equal(env.state, STATUS_OFF);
  assert.equal(env.guard.ours, true);
});

test('两个控制端都在看：一个走了不打开，都走了才打开', async () => {
  const env = fake();
  await env.guard.suspend();
  env.guard.view('v1', true);
  env.guard.view('v2', true);
  env.guard.view('v1', false);
  assert.equal(env.timers.length, 0);
  env.guard.view('v2', false);
  await env.fire();
  assert.equal(env.state, STATUS_ON);
});

test('用户自己关的防录屏：看完也不打开', async () => {
  const env = fake({ state: STATUS_OFF });
  assert.equal(await env.guard.suspend(), true);
  assert.equal(env.guard.ours, false);
  env.guard.view('v1', true);
  env.guard.view('v1', false);
  assert.equal(env.timers.length, 0);
  assert.ok(!env.runs.includes('--off'));
  assert.equal(env.state, STATUS_OFF);
});

test('看的过程中用户退出了 ScreenCheat：不再把它拉起来', async () => {
  const env = fake();
  await env.guard.suspend();
  env.state = STATUS_NOT_RUNNING;
  await env.guard.restore('测试');
  assert.ok(!env.runs.includes('--on'));
  assert.equal(env.marker, false);
});

test('看的过程中用户自己又打开了：不再运行 --on', async () => {
  const env = fake();
  await env.guard.suspend();
  env.state = STATUS_ON;
  await env.guard.restore('测试');
  assert.equal(env.runs.filter((r) => r === '--on').length, 0);
});

test('关不掉（--off 失败）：报失败，不记标记', async () => {
  const env = fake();
  env.guard; // 让 --off 返回 1
  const orig = env.state;
  env.state = STATUS_ON;
  const g = createScreenGuard({
    present: () => true,
    run: async (args) => (args[0] === '--status' ? orig : 5),
    launch: () => {},
    coveredDevices: () => [],
    marker: { exists: () => false, write: () => assert.fail('不该记标记'), remove: () => {} },
  });
  assert.equal(await g.suspend(), false);
  assert.equal(g.ours, false);
});

test('上次没来得及打开：启动时按标记补开', async () => {
  const env = fake({ state: STATUS_OFF });
  env.marker = true;
  await env.guard.recover();
  assert.equal(env.state, STATUS_ON);
  assert.equal(env.marker, false);
});

test('没有标记：启动时什么都不做', async () => {
  const env = fake({ state: STATUS_OFF });
  await env.guard.recover();
  assert.deepEqual(env.runs, []);
  assert.equal(env.state, STATUS_OFF);
});

test('退出时同步打开：关着才发 --on，没在运行不发', () => {
  const env = fake();
  return env.guard.suspend().then(() => {
    env.guard.restoreOnQuit(() => STATUS_OFF);
    assert.deepEqual(env.launched, ['--on']);
    assert.equal(env.marker, false);

    const env2 = fake();
    return env2.guard.suspend().then(() => {
      env2.guard.restoreOnQuit(() => STATUS_NOT_RUNNING);
      assert.deepEqual(env2.launched, []);
    });
  });
});

test('不是我关的：退出时什么都不做', () => {
  const env = fake({ state: STATUS_OFF });
  env.guard.restoreOnQuit(() => assert.fail('不该问状态'));
  assert.deepEqual(env.launched, []);
});

test('关和开排着队来，不会叠在一起', async () => {
  const env = fake();
  const a = env.guard.suspend();
  const b = env.guard.restore('测试');
  await Promise.all([a, b]);
  // 先关成、再打开
  assert.deepEqual(
    env.runs.filter((r) => r !== '--status'),
    ['--off', '--on']
  );
  assert.equal(env.state, STATUS_ON);
});
