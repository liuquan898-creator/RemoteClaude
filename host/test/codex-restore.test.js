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
    desktop,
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

// #2 在 #3 加载的 24 秒间切走，稍后又弹出 #4 并关闭自己。#3 从未登记过，
// 随后由它打开 #5，#3 和 #5 目前显示同一会话。只应找回 #3。
const c = { id: '01234567-1234-1234-1234-000000000003', title: '会话丙' };
const d = { id: '01234567-1234-1234-1234-000000000004', title: '会话丁' };
const three = 588821;
function missed(t) {
  const s = setup(t);
  const transferred = (ms, win, source, row) => move(ms, win, row)
    .replace('previousWindowId=1', 'previousWindowId=' + source)
    .replace('previousOwnerWebContentsId=1', 'previousOwnerWebContentsId=' + (2 * source - 1));
  s.logs = [];
  s.lines = [
    ready(1000, 1), owner(2000, 1, a),
    ready(3000, 2), owner(4000, 2, a), move(4001, 2, a),
    owner(5000, 2, b), ready(6000, 3), owner(24000, 2, c),
    owner(30000, 3, b), transferred(30001, 3, 2, b),
    ready(31000, 4), owner(33000, 4, c), transferred(33001, 4, 2, c),
    closed(35000, 2), owner(36000, 3, d), ready(37000, 5),
    owner(39000, 5, d), transferred(39001, 5, 3, d),
  ];
  s.rows = [a, b, c, d];
  s.visible = new Map([[three, d], [main, a], [one, d], [two, c]]);
  s.marked = new Set([two, three]);
  const list = () => Array.from(s.visible.keys(), (hwnd) => ({ hwnd, pid, title: 'ChatGPT' }));
  Object.assign(s.opts.native, {
    enumCodexWindows: list,
    isCodexTiled: (h) => s.marked.has(h),
  });
  s.opts.windows = list();
  s.opts.valid = (h) => !s.cancelled && s.visible.has(h) && !s.marked.has(h);
  s.opts.read = (_, { verifyId }) => s.rows.filter((r) => r.id === verifyId ||
    r.title === s.rows.find((other) => other.id === verifyId)?.title);
  s.opts.probe.header = async (h, preview) => {
    s.probes.push([h, !!preview]);
    return titleHash(s.visible.get(h));
  };
  return s;
}

test('无平铺日志时按整次启动的转移与现有页头找回漏标子窗，允许子窗副本及切页', async (t) => {
  const s = missed(t);
  assert.deepEqual(await s.run(), [first]);
  assert.deepEqual(new Set(s.probes.map(([h]) => h)), new Set(s.visible.keys()));
  assert.ok(s.probes.every(([, preview]) => !preview));
  s.marked.clear();
  assert.deepEqual((await s.run()).map((w) => w.hwnd).sort(), [one, two, three].sort());
  s.marked.add(main);
  assert.deepEqual(await s.run(), []);
});

test('整次启动缺主窗、首路由、来源、销毁记录或转移证据时放弃，不能按末次标题猜', async (t) => {
  const s = missed(t);
  for (const i of [0, 1, 5, 6, 8, 9, 12, 13, 14, 17]) {
    assert.deepEqual(await s.run(s.lines.filter((_, j) => i !== j)), [], '缺第 ' + i + ' 行');
  }
  for (const [i, replacement] of [
    [6, ready(6000, 3).replace('webContentsId=5', 'webContentsId=3')],
    [8, owner(30000, 3, b).replace('/local/' + b.id, '/')],
    [8, owner(30000, 3, b).replace('originWebContentsId=5', 'originWebContentsId=1')],
    [9, move(30001, 3, b)], // 来源变成没持有该聊天的主窗口
    [9, s.lines[9].replace('previousOwnerWebContentsId=3', 'previousOwnerWebContentsId=7')],
    [9, new Date(start + 31001).toISOString() + s.lines[9].slice(24)],
  ]) {
    const lines = s.lines.slice();
    lines[i] = replacement;
    assert.deepEqual(await s.run(lines), [], '改第 ' + i + ' 行');
  }
  for (const extra of [closed(40000, 1), ready(40000, 5), ready(40000, 6),
    owner(40000, 1, d), owner(40000, 3, a), owner(40000, 4, c).replace('/local/' + c.id, '/')]) {
    assert.deepEqual(await s.run([...s.lines, extra]), []);
  }
  assert.deepEqual(s.probes, []);
});

test('全量核对要求每个页头都能对应到唯一聊天，主窗与子窗同名、重复数不符或最小化时不登记', async (t) => {
  const s = missed(t);
  s.rows.push({ id: b.id, title: d.title });
  assert.deepEqual(await s.run(), []);
  s.rows.pop();
  s.visible.set(main, d);
  assert.deepEqual(await s.run(), []);
  s.visible.set(main, a);
  s.visible.set(three, c);
  assert.deepEqual(await s.run(), []);
  s.visible.set(three, d);
  s.opts.native.isIconic = (h) => h === main;
  assert.deepEqual(await s.run(), []);
  s.opts.native.isIconic = () => false;
  s.opts.probe.header = async (h) => h === two ? '' : titleHash(s.visible.get(h));
  assert.deepEqual(await s.run(), []);
});

test('同日缺少中间分片、其它批次文件混入或缺少跨日记录时不推断身份', async (t) => {
  const s = missed(t);
  const pathFor = (part) => s.desktop.replace('-0.log', '-' + part + '.log');
  fs.writeFileSync(pathFor(2), 'tail\n');
  assert.deepEqual(await s.run(), []);
  fs.writeFileSync(pathFor(1), 'continuation\n');
  assert.deepEqual(await s.run(), [first]);
  fs.writeFileSync(pathFor(3).replace(a.id, b.id), 'different run\n');
  assert.deepEqual(await s.run(), []);
  fs.unlinkSync(pathFor(3).replace(a.id, b.id));
  s.opts.now += 86400000;
  assert.deepEqual(await s.run(), []);
});

test('核对期间增减窗口、失去已有标记、进程重启、改名、切页或撤销候选均不找回', async (t) => {
  for (const change of [
    (s) => s.visible.delete(three),
    (s) => s.visible.set(981, b),
    (s) => s.marked.delete(two),
    (s) => { s.opts.native.processStartedAt = () => start + 1; },
    (s) => { s.rows[3] = { ...d, title: '已改名' }; },
    (s) => s.visible.set(main, d),
    (s) => s.visible.set(one, b),
    (s) => { s.cancelled = true; },
  ]) {
    const s = missed(t);
    const original = s.opts.probe.header;
    s.opts.probe.header = (h) => {
      if (h === two) change(s);
      return original(h);
    };
    assert.deepEqual(await s.run(), [], change.toString());
  }
});
