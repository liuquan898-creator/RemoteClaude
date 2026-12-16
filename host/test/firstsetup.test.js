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

/** 假的解锁服务安装器：记下调用顺序 */
function fakes({ unlockState = 'missing', unlockResult = { result: 'ok', exitCode: 0 } } = {}) {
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
  const notify = (ev) => {
    // 通知"开始"时，安装器已经在装了（页面这时问状态拿到的是正在装）
    if (ev.phase === 'start') assert.equal(unlock.installing, true);
    order.push(`notify ${ev.what} ${ev.phase}`);
    events.push(ev);
  };
  return { unlock, notify, order, events };
}

test('run：解锁服务没装、是旧版就装，先调 install 再通知开始，装完重新查锁屏、通知结果', async () => {
  for (const unlockState of ['missing', 'outdated']) {
    const f = fakes({ unlockState });
    const r = await run({ unlock: f.unlock, notify: f.notify, afterUnlock: async () => f.order.push('recheck') });
    assert.deepEqual(r, { result: 'ok', exitCode: 0 });
    assert.deepEqual(f.order, ['unlock.install', 'notify unlock start', 'recheck', 'notify unlock done'], unlockState);
    assert.deepEqual(f.events[1].result, { result: 'ok', exitCode: 0 });
  }
});

test('run：已装好、没带源码、看不出状态时不装、不通知', async () => {
  for (const state of ['current', 'no-bundle']) {
    const f = fakes({ unlockState: state });
    assert.deepEqual(await run({ unlock: f.unlock, notify: f.notify }), { skipped: state });
    assert.deepEqual(f.order, [], state);
  }
  const logs = [];
  const g = fakes({ unlockState: new Error('读不了') });
  assert.deepEqual(await run({ unlock: g.unlock, notify: g.notify, log: (m) => logs.push(m) }), { skipped: 'unknown' });
  assert.deepEqual(g.order, []);
  assert.ok(logs.some((m) => m.includes('读不了')));
});

test('run：确认框点了"否"、安装出错、装完的检查出错，照样通知结果', async () => {
  const f = fakes({ unlockResult: { result: 'canceled', exitCode: 2 } });
  assert.equal((await run({ unlock: f.unlock, notify: f.notify })).result, 'canceled');
  assert.deepEqual(f.events[1].result, { result: 'canceled', exitCode: 2 });

  const g = fakes({ unlockResult: new Error('管道坏了') });
  const r = await run({
    unlock: g.unlock,
    notify: g.notify,
    afterUnlock: async () => {
      throw new Error('查锁屏出错');
    },
  });
  assert.deepEqual(r, { result: 'failed' });
  assert.ok(g.events.some((e) => e.phase === 'done'));
});
