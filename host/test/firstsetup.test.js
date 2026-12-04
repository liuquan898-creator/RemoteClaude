'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { decide, markDone, run, MARKER } = require('../firstsetup');

const DIR = 'C:\\Users\\u\\AppData\\Roaming\\remote-claude-host';

/** 只有 names 里的文件存在 */
function existing(...names) {
  const set = new Set(names.map((n) => path.join(DIR, n)));
  return (file) => set.has(file);
}

test('decide：装好的正式版第一次运行（数据目录里什么都没有）要装', () => {
  assert.equal(decide({ dir: DIR, packaged: true, env: {}, exists: existing() }), 'run');
  // 日志目录、配置文件不算以前运行过：日志启动时就建，配置文件是登录页填了服务器才写
  assert.equal(decide({ dir: DIR, packaged: true, env: {}, exists: existing('logs', 'config.json') }), 'run');
});

test('decide：做过了不再装', () => {
  assert.equal(decide({ dir: DIR, packaged: true, env: {}, exists: existing(MARKER) }), 'done');
  assert.equal(decide({ dir: DIR, packaged: true, env: {}, exists: existing(MARKER, 'device.json') }), 'done');
});

test('decide：以前运行过（从旧版升级、重装）不装', () => {
  for (const name of ['autostart-initialized', 'device.json', 'account.json']) {
    assert.equal(decide({ dir: DIR, packaged: true, env: {}, exists: existing(name) }), 'upgrade', name);
  }
});

test('decide：开发版、另起的测试被控端不装，除非设了 RC_FIRST_SETUP=1', () => {
  assert.equal(decide({ dir: DIR, packaged: false, env: {}, exists: existing() }), 'dev');
  assert.equal(decide({ dir: DIR, packaged: true, env: { RC_HOST_PROFILE: 'C:\\tmp\\p' }, exists: existing() }), 'dev');
  assert.equal(decide({ dir: DIR, packaged: false, env: { RC_FIRST_SETUP: '1' }, exists: existing() }), 'run');
  assert.equal(
    decide({ dir: DIR, packaged: true, env: { RC_HOST_PROFILE: 'C:\\tmp\\p', RC_FIRST_SETUP: '1' }, exists: existing('account.json') }),
    'upgrade',
  );
  assert.equal(decide({ dir: DIR, packaged: false, env: { RC_FIRST_SETUP: '0' }, exists: existing() }), 'dev');
});

test('markDone：写标记，写不进去回 false', () => {
  const written = [];
  const made = [];
  assert.equal(
    markDone(DIR, { writeFile: (f, s) => written.push([f, s]), mkdir: (d, o) => made.push([d, o]) }),
    true,
  );
  assert.deepEqual(made, [[DIR, { recursive: true }]]);
  assert.equal(written[0][0], path.join(DIR, MARKER));
  assert.match(written[0][1], /^\d{4}-\d\d-\d\dT/);

  const logs = [];
  const ok = markDone(DIR, {
    mkdir: () => {},
    writeFile: () => {
      throw new Error('拒绝访问');
    },
    log: (m) => logs.push(m),
  });
  assert.equal(ok, false);
  assert.match(logs[0], /拒绝访问/);
});

/** 假的安装器：记下调用顺序 */
function fakes({ unlockState = 'missing', pluginState = 'missing', unlockResult = { result: 'ok', exitCode: 0 }, pluginResult } = {}) {
  const order = [];
  const events = [];
  const unlock = {
    installing: false,
    sourceState: async () => {
      if (unlockState instanceof Error) throw unlockState;
      return unlockState;
    },
    install: () => {
      unlock.installing = true;
      order.push('unlock.install');
      return unlockResult instanceof Error ? Promise.reject(unlockResult) : Promise.resolve(unlockResult);
    },
  };
  const plugin = {
    status: async () => {
      if (pluginState instanceof Error) throw pluginState;
      return { state: pluginState };
    },
    install: () => {
      order.push('plugin.install');
      return Promise.resolve(pluginResult || { result: 'ok', version: '1.0.12', message: '手机审批插件装好了（1.0.12）' });
    },
  };
  const notify = (ev) => {
    // 通知"开始"时，安装器已经在装了（页面这时问状态拿到的是正在装）
    if (ev.what === 'unlock' && ev.phase === 'start') assert.equal(unlock.installing, true);
    order.push(`notify ${ev.what} ${ev.phase}`);
    events.push(ev);
  };
  return { unlock, plugin, notify, order, events };
}

test('run：两样都没装就都装，先调 install 再通知开始，装完通知结果', async () => {
  const f = fakes();
  let rechecked = 0;
  const r = await run({ unlock: f.unlock, plugin: f.plugin, notify: f.notify, afterUnlock: async () => rechecked++ });
  assert.deepEqual(r.unlock, { result: 'ok', exitCode: 0 });
  assert.equal(r.plugin.result, 'ok');
  assert.equal(rechecked, 1);
  assert.ok(f.order.indexOf('unlock.install') < f.order.indexOf('notify unlock start'));
  assert.ok(f.order.indexOf('plugin.install') < f.order.indexOf('notify plugin start'));
  assert.deepEqual(
    f.events.filter((e) => e.phase === 'done').map((e) => [e.what, e.result.result]).sort(),
    [
      ['plugin', 'ok'],
      ['unlock', 'ok'],
    ],
  );
});

test('run：解锁服务是旧版也装；已装好的不装、不通知', async () => {
  const f = fakes({ unlockState: 'outdated', pluginState: 'current' });
  const r = await run({ unlock: f.unlock, plugin: f.plugin, notify: f.notify });
  assert.deepEqual(r.plugin, { skipped: 'current' });
  assert.ok(f.order.includes('unlock.install'));
  assert.ok(!f.order.includes('plugin.install'));
  assert.deepEqual(
    f.events.map((e) => `${e.what} ${e.phase}`),
    ['unlock start', 'unlock done'],
  );

  const g = fakes({ unlockState: 'current', pluginState: 'outdated' });
  const r2 = await run({ unlock: g.unlock, plugin: g.plugin, notify: g.notify });
  assert.deepEqual(r2.unlock, { skipped: 'current' });
  assert.deepEqual(g.order.filter((s) => s.endsWith('install')), ['plugin.install']);
});

test('run：插件停用了、没有 Node.js、找不到 Claude Code、没带插件时不装', async () => {
  for (const state of ['disabled', 'no-node', 'no-cli', 'no-bundle', 'current']) {
    const f = fakes({ unlockState: 'current', pluginState: state });
    const r = await run({ unlock: f.unlock, plugin: f.plugin, notify: f.notify });
    assert.deepEqual(r.plugin, { skipped: state }, state);
    assert.deepEqual(f.events, [], state);
  }
  // 插件文件不全的要修
  const f = fakes({ unlockState: 'current', pluginState: 'damaged' });
  await run({ unlock: f.unlock, plugin: f.plugin, notify: f.notify });
  assert.deepEqual(f.order.filter((s) => s.endsWith('install')), ['plugin.install']);
});

test('run：解锁服务没带源码、看不出状态时不装', async () => {
  const logs = [];
  const f = fakes({ unlockState: 'no-bundle', pluginState: 'current' });
  assert.deepEqual((await run({ unlock: f.unlock, plugin: f.plugin, notify: f.notify })).unlock, { skipped: 'no-bundle' });
  const g = fakes({ unlockState: new Error('读不了'), pluginState: new Error('坏了') });
  const r = await run({ unlock: g.unlock, plugin: g.plugin, notify: g.notify, log: (m) => logs.push(m) });
  assert.deepEqual(r, { unlock: { skipped: 'unknown' }, plugin: { skipped: 'unknown' } });
  assert.deepEqual(g.events, []);
  assert.ok(logs.some((m) => m.includes('读不了')));
  assert.ok(logs.some((m) => m.includes('坏了')));
});

test('run：确认框点了"否"、安装出错，照样通知结果，另一样不受影响', async () => {
  const f = fakes({ unlockResult: { result: 'canceled', exitCode: 2 } });
  const r = await run({ unlock: f.unlock, plugin: f.plugin, notify: f.notify });
  assert.equal(r.unlock.result, 'canceled');
  assert.equal(r.plugin.result, 'ok');
  assert.deepEqual(f.events.find((e) => e.what === 'unlock' && e.phase === 'done').result, { result: 'canceled', exitCode: 2 });

  const g = fakes({ unlockResult: new Error('管道坏了') });
  const r2 = await run({
    unlock: g.unlock,
    plugin: g.plugin,
    notify: g.notify,
    afterUnlock: async () => {
      throw new Error('查锁屏出错');
    },
  });
  assert.deepEqual(r2.unlock, { result: 'failed' });
  assert.equal(r2.plugin.result, 'ok');
  assert.ok(g.events.some((e) => e.what === 'unlock' && e.phase === 'done'));
});

test('run：两样同时装，解锁服务等确认时插件照样装完', async () => {
  let confirm;
  const f = fakes();
  f.unlock.install = () => {
    f.unlock.installing = true;
    f.order.push('unlock.install');
    return new Promise((resolve) => {
      confirm = resolve;
    });
  };
  const done = run({ unlock: f.unlock, plugin: f.plugin, notify: f.notify });
  // 等插件装完
  for (let i = 0; i < 20 && !f.events.some((e) => e.what === 'plugin' && e.phase === 'done'); i++) {
    await new Promise((r) => setImmediate(r));
  }
  assert.ok(f.events.some((e) => e.what === 'plugin' && e.phase === 'done'));
  assert.ok(!f.events.some((e) => e.what === 'unlock' && e.phase === 'done'));
  confirm({ result: 'ok', exitCode: 0 });
  const r = await done;
  assert.equal(r.unlock.result, 'ok');
});
