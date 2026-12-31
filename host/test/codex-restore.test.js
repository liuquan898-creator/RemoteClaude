'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { findPreviousPopouts } = require('../sessions/codex-restore');
const { titleHash } = require('../sessions/codex-return');

const pid = 38772;
const main = 33230932, one = 7346888, two = 51381936;
const first = { hwnd: one, pid }, second = { hwnd: two, pid };
const a = { id: '01234567-1234-1234-1234-000000000001', title: '会话甲' };
const b = { id: '01234567-1234-1234-1234-000000000002', title: '会话乙' };
const start = Date.parse('2026-12-31T00:26:42.929Z');
const time = (ms, event) => new Date(start + ms).toISOString() + ' info ' + event;
const ready = (ms, win) => time(ms, '[window-manager] window ready-to-show appearance=primary hostId=local startupElapsedMs=192 ' +
  'webContentsId=' + (2 * win - 1) + ' windowId=' + win);
const owner = (ms, win, row) => time(ms, '[electron-message-handler] IAB_LIFECYCLE received browser sidebar owner sync ' +
  'browserTabId=null conversationId=client-new-thread:' + a.id + ' originWebContentsId=' + (2 * win - 1) +
  ' ownerRoutePath=/local/' + row.id + ' windowId=' + win);
const move = (ms, win, row) => time(ms, '[browser-session-registry] IAB_LIFECYCLE rebound captured session route ' +
  'conversationId=' + row.id + ' ownerWebContentsId=' + (2 * win - 1) + ' previousOwnerWebContentsId=1 previousWindowId=1 windowId=' + win);
const closed = (ms, win) => time(ms, '[browser-session-registry] IAB_LIFECYCLE removed browser session window windowId=' + win);
function tiler(ms, hwnd, close = false) {
  const d = new Date(start + ms);
  const stamp = new Date(+d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 19).replace('T', ' ');
  return stamp + ' INFO ' + (close ? '窗口关闭/隐藏：' + hwnd : '发现新窗口：' + hwnd + '「ChatGPT」');
}

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-restore-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, '2026', '12', '31');
  fs.mkdirSync(dir, { recursive: true });
  const logPath = path.join(root, 'tiler.log');
  const desktop = path.join(dir, 'codex-desktop-' + a.id + '-' + pid + '-t0-i1-002643-0.log');
  const state = {
    logs: [tiler(104000, one), '2026-12-30 17:29:48 INFO 平铺已启动', tiler(164000, two)],
    lines: [ready(3000, 1), ready(4000, 2), closed(5000, 2),
      ready(6000, 4), owner(101000, 4, a), move(101001, 4, a),
      owner(156000, 1, b), ready(158000, 5), owner(161000, 5, b), move(161000, 5, b)],
    probes: [],
    opts: {
      windows: [two, main, one].map((hwnd) => ({ hwnd, pid, title: 'ChatGPT' })),
      logPath, root, now: start + 200000, read: () => [a, b],
      native: { processStartedAt: () => start, isIconic: () => false },
      valid: () => true,
      // 主窗口和第二个独立窗打开同一聊天，不能靠当前页头区分。
      probe: { header: async (h) => { state.probes.push(h); return titleHash(h === one ? a : b); } },
    },
    async run(lines = state.lines, logs = state.logs) {
      fs.writeFileSync(desktop, lines.join('\n') + '\n');
      fs.writeFileSync(logPath, logs.join('\n') + '\n');
      return findPreviousPopouts(state.opts);
    },
  };
  return state;
}

test('旧版平铺重启丢失两个登记，按登记顺序恢复，主窗与第二窗显示同一聊天也不接管主窗', async (t) => {
  const s = setup(t);
  fs.writeFileSync(s.opts.logPath + '.1', s.logs.shift() + '\n');
  assert.deepEqual(await s.run(), [first, second]);
  assert.deepEqual(s.probes.sort(), [one, two].sort());
  s.opts.valid = (h) => h !== one; // 已有新版本存活标记
  assert.deepEqual(await s.run(), [second]);
});

test('没有旧登记、进程已更换、关闭或标题不符时不启动页头探测', async (t) => {
  const s = setup(t);
  for (const logs of [[], [tiler(-10000, two)], [tiler(104000, one), tiler(105000, one, true)],
    [tiler(164000, two).replace('ChatGPT', 'Claude')], [...s.logs, tiler(164000, main)]]) {
    assert.deepEqual(await s.run(s.lines, logs), []);
  }
  s.opts.native.processStartedAt = () => start + 170000;
  assert.deepEqual(await s.run(), []);
  s.opts.native.processStartedAt = () => 0;
  assert.deepEqual(await s.run(), []);
  assert.deepEqual(s.probes, []);
});

test('要求主窗仍在、窗口数一致，拒绝已销毁、首路由空白、未转移或后续改聊的窗口', async (t) => {
  const s = setup(t);
  for (const lines of [s.lines.slice(1), [...s.lines, closed(166000, 1)], [...s.lines, closed(166000, 5)],
    [...s.lines, ready(170000, 6)]]) assert.deepEqual(await s.run(lines), []);
  for (const lines of [s.lines.slice(0, -1), [...s.lines, owner(170000, 5, a)],
    [...s.lines.slice(0, -2), owner(159000, 5, a).replace('/local/' + a.id, '/'), ...s.lines.slice(-2)]]) {
    assert.deepEqual(await s.run(lines), [first]);
  }
  assert.deepEqual(await s.run(s.lines, [tiler(150000, two), tiler(180000, one)]), []);
});

test('拒绝重名、错页、最小化、核验中销毁的窗口，且不复用同一条转移证据', async (t) => {
  const s = setup(t);
  s.opts.read = () => [a, b, { id: 'other', title: b.title }];
  assert.deepEqual(await s.run(), [first]);
  s.opts.read = () => [a, b];
  s.opts.native.isIconic = (h) => h === one;
  assert.deepEqual(await s.run(), [second]);
  s.opts.native.isIconic = () => false;
  s.opts.probe.header = async () => titleHash(b);
  assert.deepEqual(await s.run(), [second]);
  assert.deepEqual(await s.run(s.lines, [tiler(163000, one), tiler(164000, two)]), []);
  let active = true;
  s.opts.valid = () => active;
  s.opts.probe.header = async () => { active = false; return titleHash(b); };
  assert.deepEqual(await s.run(), []);
});

test('后窗核验期间先前已核验的窗口也可能被销毁，最终返回前逐个重新检查', async (t) => {
  const s = setup(t);
  const destroyed = new Set();
  s.opts.valid = (h) => !destroyed.has(h);
  s.opts.probe.header = async (h) => {
    if (h === one) destroyed.add(two);
    return titleHash(h === one ? a : b);
  };
  assert.deepEqual(await s.run(), [first]);
  s.opts.probe.header = async (h) => { destroyed.add(h); return titleHash(a); };
  assert.deepEqual(await s.run(), []);
});

test('最后一个页头超时不拖住已核对的其他窗口', async (t) => {
  const s = setup(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  s.opts.probe.header = async (h) => {
    if (h === two) return titleHash(b);
    t.mock.timers.tick(4001);
    return new Promise(() => {});
  };
  assert.deepEqual(await s.run(), [second]);
});
