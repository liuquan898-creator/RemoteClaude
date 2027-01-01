'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createManualWindows } = require('../sessions/codex-manual');
const { createLogReader, createProof } = require('../sessions/codex-manual-log');
const { titleHash } = require('../sessions/codex-return');

const at = Date.parse('2026-12-31T00:29:51.378Z');
const uuid = '01234567-1234-1234-1234-000000000001';
const row = { id: uuid, title: '会话甲' };
const hash = titleHash(row);
const binding = { id: 'codex:' + uuid, pid: 42 };
const entry = (ms, line) => new Date(at + ms).toISOString() + ' info ' + line;
const start = entry(0, '[window-manager] window ready-to-show appearance=primary hostId=local startupElapsedMs=211 webContentsId=3 windowId=2');
const owner = (ms, path = '/local/' + uuid) => entry(ms,
  '[electron-message-handler] IAB_LIFECYCLE received browser sidebar owner sync browserTabId=null conversationId=client-new-thread:' +
  uuid + ' originWebContentsId=3 ownerRoutePath=' + path + ' windowId=2');
const transfer = (ms) => entry(ms, '[browser-session-registry] IAB_LIFECYCLE rebound captured session route conversationId=' +
  uuid + ' ownerWebContentsId=3 previousOwnerWebContentsId=1 previousWindowId=1 windowId=2');
const capture = entry(1760, '[browser-session-registry] IAB_LIFECYCLE captured session route conversationId=' +
  uuid + ' disposeAfterSessionActivity=false ownerWebContentsId=3 windowId=2');
const startup = entry(2860, '[electron-message-handler] client.performance.span initialSurface=thread marksMs=' +
  'x'.repeat(700) + ' name=app_start outcome=success rendererWebContentsId=3 rendererWindowAppearance=primary rendererWindowId=2');
const second = (line) => line.replace('webContentsId=3', 'webContentsId=4')
  .replace('originWebContentsId=3', 'originWebContentsId=4')
  .replace('ownerWebContentsId=3', 'ownerWebContentsId=4').replace('windowId=2', 'windowId=3');
const newStart = (ms) => second(start.replace(start.slice(0, 24), new Date(at + ms).toISOString()));

test('主窗口也可能是 primary 并显示聊天，核对其他窗口转来的首个路由', () => {
  const first = owner(1759), moved = transfer(1760);
  const check = (lines) => {
    const p = createProof(at + 80);
    for (const line of lines) p.accept(line);
    return p.check(at + 6000);
  };
  assert.equal(check([start, first, moved]), uuid);
  for (const lines of [
    [start.replace('windowId=2', 'windowId=1'), first, moved],
    [start, first], [start, moved], [first, moved], [start, start, first, moved],
    [start, owner(1700, '/'), first, moved], [start, first, moved, owner(2712, '/')],
    [start, first, moved, owner(2700, '/local/' + uuid.slice(0, -1) + '2')],
    [start, first, moved, entry(2100, '[browser-session-registry] IAB_LIFECYCLE removed browser session window windowId=2')],
    [start, first, transfer(4500)],
    [start, first.replace('originWebContentsId=3', 'originWebContentsId=4'), moved],
    [start, first, moved.replace('previousWindowId=1', 'previousWindowId=2')],
    [start, first, moved.replace('ownerWebContentsId=3', 'ownerWebContentsId=1')],
    [start, first, moved.replace(uuid, uuid.slice(0, -1) + '2')],
    [start, first, moved.replace('windowId=2', 'windowId=7')],
    [start, first, moved.replace('[browser-session-registry]', '[other]')],
  ]) assert.ok(!check(lines));
  const stale = createProof(at + 10000);
  [start, first, moved].forEach(stale.accept);
  assert.equal(stale.check(at + 20000), false);
});

test('本次启动还未访问过的会话须同时核对首个路由、捕获记录和同一窗口的启动页', () => {
  const first = owner(1759);
  const check = (lines) => {
    const p = createProof(at);
    lines.forEach(p.accept);
    return p.check(at + 6000);
  };
  const valid = [start, first, capture, startup];
  assert.equal(check(valid), uuid);
  for (const lines of [
    valid.map((line) => line.replace('windowId=2', 'windowId=1').replace('rendererWindowId=2', 'rendererWindowId=1')),
    [start, owner(100, '/'), first, capture, startup],
    [start, first, capture, startup, owner(2960, '/')],
    [start, first, capture], [start, first, startup],
    [start, first, capture.replace('false', 'true'), startup],
    [start, first, capture.replace(uuid, uuid.slice(0, -1) + '2'), startup],
    [start, first, second(capture), startup],
    [start, first, capture.replace('ownerWebContentsId=3', 'ownerWebContentsId=7'), startup],
    [start, first, capture, startup.replace('initialSurface=thread', 'initialSurface=home')],
    [start, first, capture, startup.replace('rendererWebContentsId=3', 'rendererWebContentsId=7')],
    [start, first, capture, startup.replace('rendererWindowId=2', 'rendererWindowId=3')],
    [start, first, capture, startup.replace('name=app_start', 'name=thread_navigation')],
  ]) assert.ok(!check(lines));
});

test('连续两次右键相差 1.5 秒，分别使用各自的首路由，第二个聊天先加载也不会串窗', () => {
  const other = uuid.slice(0, -1) + '2';
  const firstPair = [owner(95000), transfer(95001)];
  const secondPair = [second(owner(3500, '/local/' + other)), second(transfer(3501).replace(uuid, other))];
  const check = (shown, events) => {
    const p = createProof(at + shown);
    events.forEach(p.accept);
    return p.check(at + 98000);
  };
  const both = [start, newStart(1500), ...secondPair, ...firstPair];
  assert.equal(check(60, both), uuid);
  assert.equal(check(1570, both), other);
  // 两条 ready 同时落入两次 SHOW 的时间范围，仍按各自最近的一条核验。
  const adjacent = [start, newStart(800), ...secondPair, ...firstPair];
  assert.equal(check(50, adjacent), uuid);
  assert.equal(check(840, adjacent), other);
  assert.equal(check(390, adjacent), false);
  // 当前窗是主窗、先开空白页再切到和前窗同名的聊天，或只有前窗日志，均不得套用前窗证据。
  assert.equal(check(1570, [start, newStart(1500).replace('windowId=3', 'windowId=1'), ...firstPair]), false);
  assert.equal(check(1570, [start, newStart(1500), second(owner(2000, '/')),
    second(owner(2700)), second(transfer(2701)), ...firstPair]), false);
  assert.equal(check(1570, [start, ...firstPair]), false);
  assert.ok(!check(1570, [start, newStart(1500), second(owner(3500)), ...firstPair]));
});

test('增量读取同 PID 主线程日志，跨写入和换行读取慢窗口，不重读整个文件', async () => {
  const name = 'codex-desktop-' + uuid + '-42-t0-i1-002643-0.log';
  let text = 'x'.repeat(1024 * 1024) + '\n' + start + '\r';
  const chunks = [];
  const io = {
    readdir: async () => [name, name.replace('-42-', '-41-'), name.replace('-t0-', '-t2-')],
    open: async (file, mode) => {
      assert.ok(file.endsWith(name));
      assert.equal(mode, 'r');
      return {
        stat: async () => ({ size: text.length }),
        async read(buffer, offset, size, pos) {
          chunks.push(size);
          return { bytesRead: buffer.write(text.slice(pos, pos + size), offset) };
        },
        async close() {},
      };
    },
  };
  const read = createLogReader(42, at, 'mock', io);
  assert.equal(await read(at + 1000), null);
  text += '\n';
  assert.equal(await read(at + 2000), null);
  assert.equal(await read(at + 94000), null);
  const chunk = owner(95000) + '\n' + transfer(95001) + '\n';
  text += chunk.slice(0, 100);
  assert.equal(await read(at + 95100), null);
  text += chunk.slice(100);
  assert.equal(await read(at + 96000), null);
  assert.equal(await read(at + 97000), uuid);
  assert.deepEqual(chunks, [512 * 1024, 1, 100, chunk.length - 100]);
  text = start;
  await assert.rejects(read(at + 98000), /log gap/);
});

test('跨 UTC 年末换日志目录，仍可把就绪事件与次日较晚到达的首路由对应起来', async () => {
  const shown = Date.parse('2026-12-31T23:59:59.800Z');
  const file = 'codex-desktop-' + uuid + '-42-t0-i1-235959-0.log';
  const shift = (line) => new Date(shown + Date.parse(line.slice(0, 24)) - at).toISOString() + line.slice(24);
  const dirs = new Map([
    [path.join('mock', '2026', '12', '31'), [shift(start)]],
    [path.join('mock', '2027', '01', '01'), []],
  ]);
  const read = createLogReader(42, shown, 'mock', {
    readdir: async (dir) => dirs.has(dir) ? [file] : [],
    open: async (name) => {
      const data = dirs.get(path.dirname(name)).map((line) => line + '\n').join('');
      return {
        stat: async () => ({ size: data.length }),
        read: async (buffer, offset, size, pos) => ({ bytesRead: buffer.write(data.slice(pos, pos + size), offset) }),
        close: async () => {},
      };
    },
  });
  assert.equal(await read(shown + 1000), null);
  dirs.get(path.join('mock', '2027', '01', '01')).push(shift(owner(24429)), shift(transfer(24430)));
  assert.equal(await read(shown + 27000), uuid);
});

function setup(t, overrides = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const state = { now: at, enabled: true, automatic: new Set(), busy: false, index: [row], reads: 0, popouts: [], logs: [],
    windows: new Map([[10, { pid: 42, hash }], [12, { pid: 42, hash }]]) };
  const native = {
    enumCodexWindows: () => [...state.windows].map(([hwnd, w]) => ({ hwnd, pid: w.pid })),
    isCodexWindow: (h) => state.windows.has(h),
    isIconic: (h) => !!state.windows.get(h)?.minimized,
    windowPid: (h) => state.windows.get(h)?.pid,
  };
  const manual = createManualWindows({
    native, enabled: () => state.enabled, isAutomatic: (hwnd) => state.automatic.has(hwnd),
    navigating: () => state.busy, now: () => state.now,
    createReader: () => async () => { state.reads++; return state.proof?.() ?? uuid; },
    read: (_, { verifyId }) => { assert.equal(verifyId, uuid); return state.index; },
    probe: {
      header: async (hwnd, preview = false, { allowPanel = false } = {}) => {
        assert.equal(preview, false);
        if (state.panel && !allowPanel) return '';
        return state.header ? state.header(hwnd) : state.windows.get(hwnd)?.hash;
      }, close() {},
    },
    log: (s) => state.logs.push(s), onPopout: (hwnd) => state.popouts.push(hwnd),
    ...overrides,
  });
  manual.start();
  t.after(manual.stop);
  function show() {
    state.windows.set(11, { pid: 42, hash });
    manual.shown(11, 42);
  }
  async function tick(ms = 1000) {
    state.now += ms;
    t.mock.timers.tick(ms);
    await new Promise(setImmediate);
  }
  return { state, show, tick, manual };
}

test('右面板遮住标题的手动子窗可按开窗记录和工作区身份登记，自动折叠仍须真实页头', async (t) => {
  const { state, show, tick, manual } = setup(t);
  state.panel = true;
  show();
  await tick();
  assert.deepEqual(state.popouts, [11]);
  assert.equal(await manual.verify(11, binding), false);
  state.panel = false;
  assert.equal(await manual.verify(11, binding), true);
});

test('连续两扇手动独立窗分别核对索引与页头，各触发一次平铺，后窗先就绪', async (t) => {
  const other = { id: uuid.slice(0, -1) + '2', title: '会话乙' };
  const lines = [start, newStart(1500), second(owner(3500, '/local/' + other.id)),
    second(transfer(3501).replace(uuid, other.id)), owner(95000), transfer(95001)];
  const { state, show, tick, manual } = setup(t, {
    createReader: (_, shownAt) => {
      const p = createProof(shownAt);
      let i = 0;
      return async (now) => {
        while (i < lines.length && Date.parse(lines[i].slice(0, 24)) <= now) p.accept(lines[i++]);
        return p.check(now);
      };
    },
    read: (_, { verifyId }) => [row, other].filter((r) => r.id === verifyId),
  });
  show();
  await tick(1500);
  state.windows.set(13, { pid: 42, hash: titleHash(other) });
  manual.shown(13, 42);
  await tick(4000);
  assert.deepEqual(state.popouts, [13]);
  assert.equal(manual.forWindow(13, 42).id, 'codex:' + other.id);
  await tick(92000);
  assert.deepEqual(state.popouts, [13, 11]);
  assert.equal(manual.forWindow(11, 42).id, binding.id);
});

test('只接纳新出现并通过双重核对的手动会话窗，重复显示不重排，侧栏仅接受有效原绑定', async (t) => {
  const { state, show, tick, manual } = setup(t);
  manual.shown(10, 42);
  manual.shown(12, 42);
  show();
  await tick();
  manual.shown(11, 42);
  await tick();
  assert.equal(state.reads, 1);
  assert.deepEqual(state.popouts, [11]);
  assert.ok(state.logs.every((s) => !s.includes(uuid) && !s.includes(row.title)));
  assert.equal(manual.forWindow(10, 42), undefined);
  assert.deepEqual(manual.forWindow(11, 42), { hwnd: 11, hash, ...binding });
  assert.ok(await manual.verify(11, binding));
  for (const wrong of [{ ...binding, pid: 7 }, { ...binding, id: 'codex:other' }]) {
    assert.equal(await manual.verify(11, wrong), false);
  }
  state.index = [row, { id: 'other', title: row.title }];
  assert.equal(await manual.verify(11, binding), false);
  state.index = [row];
  state.windows.get(11).minimized = true;
  assert.equal(await manual.verify(11, binding), false);
  state.windows.get(11).minimized = false;
  state.windows.get(11).hash = 'changed';
  assert.equal(await manual.verify(11, binding), false);
  state.header = () => { manual.destroyed(11); return hash; };
  assert.equal(await manual.verify(11, binding), false);
  assert.equal(manual.isPopout(11, 42), false);
});

test('手机弹窗不重复接管，核对过程中另有导航时允许稍后重试', async (t) => {
  const { state, show, tick, manual } = setup(t);
  state.automatic.add(11);
  show();
  state.automatic.delete(11);
  manual.shown(11, 42);
  await tick();
  assert.equal(state.reads, 0);
  manual.destroyed(11);
  show();
  state.header = () => { state.busy = true; return hash; };
  await tick();
  assert.deepEqual(state.popouts, []);
  state.busy = false;
  state.header = null;
  await tick();
  assert.deepEqual(state.popouts, [11]);
});

test('页头读取期间手机开始延迟核验，不抢先认领，手机失败后等同一 UUID 改名完成', async (t) => {
  let pending = false, probes = 0;
  const renamed = { id: uuid, title: '新标题' };
  const { state, show, tick, manual } = setup(t, { isPending: () => pending });
  state.header = () => {
    if (!probes++) pending = true;
    return state.windows.get(11).hash;
  };
  show();
  await tick();
  state.windows.get(11).hash = titleHash(renamed);
  await tick(24000);
  assert.equal(probes, 1);
  assert.equal(state.reads, 2);
  pending = false;
  await tick();
  state.index = [renamed, { id: 'other', title: renamed.title }];
  await tick();
  assert.deepEqual(state.popouts, []);
  state.index = [renamed];
  await tick();
  assert.deepEqual(state.popouts, [11]);
  assert.equal(manual.forWindow(11, 42).hash, titleHash(renamed));
  assert.ok(state.logs.every((s) => !s.includes(uuid) && !s.includes(renamed.title) && !s.includes(row.title)));
});

test('等待改名期间若路由切走或超过时限，恢复原页头也不得重新登记', async (t) => {
  const { state, show, tick, manual } = setup(t, { read: () => state.index });
  for (const changeRoute of [true, false]) {
    show();
    state.index = [];
    await tick();
    const other = { ...row, id: uuid.slice(0, -1) + '2' };
    state.index = [changeRoute ? other : row];
    if (changeRoute) state.proof = () => other.id;
    await tick(changeRoute ? 1000 : 159000);
    state.proof = null;
    state.index = [row];
    await tick();
    assert.deepEqual(state.popouts, []);
    assert.equal(manual.forWindow(11, 42), undefined);
    manual.destroyed(11);
  }
});

test('手机导航期间两窗同时显示，保留手动候选，永久放弃已由手机认领的那一扇', async (t) => {
  const { state, show, tick, manual } = setup(t);
  state.busy = true;
  const probes = [];
  state.header = (hwnd) => { probes.push(hwnd); return hash; };
  show();
  state.windows.set(13, { pid: 42, hash });
  manual.shown(13, 42);
  await tick();
  assert.deepEqual(probes, []);
  state.automatic.add(13);
  state.busy = false;
  await tick();
  state.automatic.clear();
  await tick();
  assert.deepEqual(probes, [11]);
  assert.deepEqual(state.popouts, [11]);
});

test('缺少来源、新旧窗口 PID 变化、错页、重名、超时、禁用或重启都不能继续登记', async (t) => {
  const { state, show, tick, manual } = setup(t);
  for (const invalidate of [
    () => state.windows.clear(),
    () => { state.windows.delete(10); state.windows.delete(12); },
    () => { manual.destroyed(10); state.automatic.add(10); manual.shown(10, 42); state.automatic.clear(); },
    () => { state.windows.get(11).pid++; },
    () => { state.windows.get(11).hash = 'different'; },
    () => { state.index = []; },
    () => { state.index = [row, { title: row.title, id: 'other' }]; },
    () => { state.now += 161000; },
    () => { state.enabled = false; },
    () => { state.proof = () => false; },
    () => { state.proof = () => { throw new Error('log unavailable'); }; },
    () => { state.header = () => { manual.stop(); manual.start(); return hash; }; },
    () => { state.header = () => { manual.destroyed(11); return hash; }; },
  ]) {
    manual.stop();
    state.windows = new Map([[10, { pid: 42, hash }]]);
    Object.assign(state, { enabled: true, header: null, proof: null, index: [row] });
    manual.start();
    show();
    invalidate();
    await tick();
    assert.deepEqual(state.popouts, [], String(invalidate));
  }
});
