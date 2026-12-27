'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createCodex } = require('../sessions/codex');
const { createWindowSessions, createProbe } = require('../sessions/codex-windows');
const { titleHash } = require('../sessions/codex-return');

const a = '01234567-1234-1234-1234-000000000001';
const b = '01234567-1234-1234-1234-000000000002';
const id = 'codex:' + a;
const rows = [{ id: a, title: '原来的 A' }, { id: b, title: '其他 B' }];
const hash = titleHash(rows[0]);
const other = titleHash(rows[1]);
const changed = { ok: false, code: 'codex-changed' };

function fixture() {
  const state = { fg: 10, enabled: true, rows: structuredClone(rows), invoked: 0, headers: 0, urls: [],
    restored: [], posted: [], popouts: [],
    windows: new Map([[10, { pid: 42, hash }]]) };
  const native = {
    foreground: () => state.fg,
    enumCodexWindows: () => [...state.windows].map(([hwnd, w]) => ({ hwnd, pid: w.pid, title: 'ChatGPT', minimized: !!w.minimized })),
    windowPid: (h) => state.windows.get(h)?.pid,
    isCodexWindow: (h) => state.windows.has(h),
    isIconic: (h) => !!state.windows.get(h)?.minimized,
    bringToFront: (h) => { state.fg = h; },
    restoreIfMinimized(h) {
      if (!state.windows.get(h)?.minimized) return false;
      state.restored.push(h);
      state.windows.get(h).minimized = false;
      return true;
    },
    postClose(h) {
      state.posted.push(h);
      return state.postClose ? state.postClose(h) : state.windows.delete(h);
    },
  };
  const wait = async (ms) => state.tick?.(ms);
  const enabled = () => state.enabled;
  const bindings = createWindowSessions({
    enabled, native, wait,
    onPopout: (h) => state.popouts.push(h),
    probe: { close() {}, header: async (h) => {
      state.headers++;
      return state.header ? state.header(h) : state.windows.get(h)?.hash;
    } },
    invoke: async (h, pid, title, signal) => {
      state.invoked++;
      assert.deepEqual([h, pid, title, signal.aborted], [10, 42, hash, false]);
      return state.invoke?.(signal) || false;
    },
  });
  const api = createCodex({ native, enabled, bindings, wait, read: () => state.rows,
    openUrl: async (url) => { state.urls.push(url); state.fg = 10; }, log() {} });
  const open = () => api.navigate(id, false);
  const list = () => api.list({ groups: [] }).groups.flatMap((g) => g.sessions);
  return { state, api, bindings, open, list };
}

async function verifiedPopout() {
  const f = fixture();
  f.state.invoke = () => {
    f.state.windows.set(11, { pid: 42, hash });
    f.state.fg = 11;
    return true;
  };
  const popup = await f.open();
  assert.equal(popup.hwnd, 11);
  const close = () => f.api.closeWindow(popup.hwnd, popup.title);
  return { ...f, popup, close };
}

test('历史会话要等页头切换到目标，前台持续显示别的聊天时拒绝成功回执', async () => {
  const { state, open } = fixture();
  state.windows.get(10).hash = other;
  assert.deepEqual(await open(), changed);
  assert.equal(state.invoked, 0);
  state.tick = (ms) => { if (ms === 180) state.windows.get(10).hash = hash; };
  assert.equal((await open()).codexSession, id);
  assert.equal(state.invoked, 1);
});

test('无页头、重名、无标题和截断标题时均不猜测或弹出窗口', async () => {
  const { state, open } = fixture();
  state.windows.get(10).hash = '';
  assert.deepEqual(await open(), changed);
  state.windows.get(10).hash = hash;
  for (const title of ['', rows[1].title, 'a'.repeat(200)]) {
    state.rows[0].title = title;
    assert.deepEqual(await open(), changed);
  }
  assert.equal(state.invoked, 0);
});

test('开启 Codex 后自动弹出独立窗口，确认进程和标题才标为已打开，再次打开复用，消失后清理', async () => {
  const { state, list, open, bindings } = fixture();
  state.invoke = () => { state.windows.set(11, { hash, pid: 42 }); state.fg = 11; return true; };
  const first = await open();
  assert.deepEqual(first, { ok: true, hwnd: 11, title: 'Codex · 原来的 A', codexSession: id, created: true, envOk: true });
  assert.deepEqual(list().map((s) => s.open), [true, false]);
  state.fg = 10;
  assert.deepEqual(await open(), { ...first, created: false });
  assert.equal(state.urls.length, 1);
  assert.equal(state.invoked, 1);
  assert.equal(state.fg, 11);
  state.windows.delete(11);
  assert.equal(list()[0].open, false);
  bindings.forget();
});

test('关闭 Codex 共享时清除已登记的独立窗口，重新开启不会恢复旧窗口关闭权限', async () => {
  const { state, api, bindings, list, close, open } = await verifiedPopout();
  assert.equal(bindings.isPopout(11, 42), true);
  state.enabled = false;
  bindings.forget(); // 对应主进程关闭 Codex 共享时的清理
  assert.deepEqual(api.windows(), []);
  assert.deepEqual(list(), []);
  assert.deepEqual(await open(), { ok: false, code: 'not-found' });
  assert.deepEqual(await close(), { ok: false, code: 'not-closable' });
  assert.equal(state.invoked, 1);

  state.enabled = true;
  assert.equal(bindings.lookup(id), undefined);
  assert.equal(list()[0].open, false);
  assert.deepEqual(await close(), { ok: false, code: 'not-closable' });
  assert.deepEqual(state.posted, []);
  state.invoke = () => { state.windows.set(12, { hash, pid: 42 }); state.fg = 12; return true; };
  assert.equal((await open()).hwnd, 12);
  assert.equal(state.invoked, 2);
  assert.deepEqual(api.windows().filter((w) => w.closable).map((w) => w.hwnd), [12]);
});

test('弹出过程中关闭并重新开启总开关，旧操作不能跨过停用期登记独立窗口', async () => {
  const { state, api, bindings, open, list } = fixture();
  state.invoke = (signal) => {
    state.enabled = false;
    bindings.forget();
    state.enabled = true;
    assert.equal(signal.aborted, true);
    state.windows.set(11, { hash, pid: 42 });
    state.fg = 11;
    return true;
  };
  assert.deepEqual(await open(), changed);
  assert.equal(state.invoked, 1);
  assert.deepEqual(state.popouts, []);
  assert.equal(list()[0].open, false);
  assert.ok(api.windows().every((w) => !w.closable));
});

test('高缩放屏幕上新窗口先出现，超过两秒才挂上目标页头，核对后只登记一次', async () => {
  const { state, open } = fixture();
  state.invoke = () => { state.windows.set(11, { hash: '', pid: 42 }); state.fg = 11; return true; };
  let elapsed = 0;
  state.tick = (ms) => {
    if (state.fg === 11 && (elapsed += ms) >= 2500) state.windows.get(11).hash = hash;
  };
  assert.equal((await open()).hwnd, 11);
  assert.deepEqual(state.popouts, [11]);
});

test('核对新窗口页头期间又冒出另一窗口时，不登记关闭权限', async () => {
  const { state, open, api } = fixture();
  state.invoke = () => { state.windows.set(11, { hash, pid: 42 }); state.fg = 11; return true; };
  state.header = (hwnd) => {
    if (hwnd === 11) state.windows.set(12, { hash, pid: 42 });
    return hash;
  };
  assert.deepEqual(await open(), changed);
  assert.ok(api.windows().every((w) => !w.closable));
});

test('弹出时出现同名的其他进程、多窗口、错误聊天、用户切走或中途关闭都不能误绑定', async () => {
  for (const problem of ['wrong-pid', 'multiple', 'wrong-title', 'lost-focus', 'cancelled']) {
    const { state, open, bindings, list } = fixture();
    state.invoke = (signal) => {
      state.windows.set(11, { pid: problem === 'wrong-pid' ? 17 : 42, hash: problem === 'wrong-title' ? other : hash });
      if (problem === 'multiple') state.windows.set(12, { pid: 42, hash });
      if (problem === 'cancelled') { bindings.forget(); assert.ok(signal.aborted); }
      state.fg = problem === 'lost-focus' ? 999 : 11;
      return true;
    };
    assert.deepEqual(await open(), changed, problem);
    assert.equal(list()[0].open, false);
  }
});

test('最小化的独立窗口不能直接关闭，再次打开时还原、核对并复用，不再次弹出或触发平铺', async () => {
  const { state, api, open, popup, close } = await verifiedPopout();
  state.fg = 10;
  state.windows.get(11).minimized = true;
  assert.equal(api.windows().find((w) => w.hwnd === 11).closable, false);
  assert.deepEqual(await close(), { ok: false, code: 'not-closable' });
  assert.deepEqual(state.posted, []);
  assert.deepEqual(state.restored, []);
  assert.deepEqual(await open(), { ...popup, created: false });
  assert.deepEqual(state.restored, [11]);
  assert.equal(state.fg, 11);
  assert.equal(state.urls.length, 1);
  assert.equal(state.invoked, 1);
  assert.deepEqual(state.popouts, [11]);
  assert.equal(api.windows().find((w) => w.hwnd === 11).closable, true);
});

test('只给本次核验的独立窗口开放关闭，关窗不抢焦点，会话仍在但已打开标记清除', async () => {
  const { state, api, bindings, list, popup, close } = await verifiedPopout();
  state.fg = 10;
  state.windows.set(12, { pid: 42, hash }); // 同进程同标题，未经本次弹出
  assert.deepEqual(api.windows().map((w) => [w.hwnd, w.title, w.closable]), [
    [10, 'Codex', false], [11, popup.title, true], [12, 'Codex', false],
  ]);
  for (const h of [10, 12, 99]) {
    assert.deepEqual(await api.closeWindow(h, popup.title), { ok: false, code: 'not-closable' });
  }
  for (const title of [null, '', rows[0].title, 'Codex · 其他 B']) {
    assert.deepEqual(await api.closeWindow(11, title), { ok: false, code: 'changed' });
  }
  assert.deepEqual(state.posted, []);
  assert.deepEqual(await close(), { ok: true, title: popup.title });
  assert.equal(state.fg, 10);
  assert.deepEqual([...state.windows.keys()], [10, 12]);
  assert.equal(bindings.lookup(id), undefined);
  assert.ok(list().some((s) => s.id === id && !s.open));
  assert.deepEqual(await close(), { ok: false, code: 'not-closable' });
  assert.deepEqual(state.posted, [11]);
});

test('退回主窗口、来源主窗口已消失、进程换代及共享关闭时只读，不向任何窗口发关闭消息', async () => {
  const fallback = fixture();
  const main = await fallback.open();
  assert.equal(main.hwnd, 10);
  assert.deepEqual(await fallback.api.closeWindow(main.hwnd, main.title), { ok: false, code: 'not-closable' });
  assert.deepEqual(fallback.state.posted, []);
  for (const invalidate of [
    (s) => s.windows.delete(10),
    (s) => { s.windows.get(10).pid = 123; },
    (s) => { s.windows.get(11).pid = 123; },
    (s) => { s.enabled = false; },
  ]) {
    const { state, api, close } = await verifiedPopout();
    invalidate(state);
    assert.ok(api.windows().every((w) => !w.closable));
    assert.deepEqual(await close(), { ok: false, code: 'not-closable' });
    assert.deepEqual(state.posted, []);
  }
});

test('关窗前重新核对聊天，切页、存档、重名或索引和页头同步改名都保留窗口', async () => {
  for (const alter of [
    (s) => { s.windows.get(11).hash = other; },
    (s) => { s.rows.shift(); },
    (s) => { s.rows[1].title = s.rows[0].title; },
    (s) => { s.rows[0].title = '新的 A'; s.windows.get(11).hash = titleHash(s.rows[0]); },
  ]) {
    const { state, close } = await verifiedPopout();
    alter(state);
    assert.deepEqual(await close(), { ok: false, code: 'changed' }, alter.toString());
    assert.deepEqual(state.posted, []);
  }
});

test('关窗等待页头期间不能抢占导航、重复关闭或写入，期间身份发生变化时中止关闭', async () => {
  for (const intervene of [
    (s) => { s.windows.get(11).pid++; },
    (s) => { s.windows.delete(10); },
    (s) => { s.windows.get(11).minimized = true; },
    (s) => { s.rows[1].title = s.rows[0].title; },
    (s) => { s.enabled = false; },
    (s, bindings) => bindings.forget(),
  ]) {
    const { state, api, open, bindings, close } = await verifiedPopout();
    let release;
    state.header = () => new Promise((resolve) => { release = resolve; });
    const closing = close();
    assert.equal(api.navigating(), true);
    assert.deepEqual(await open(), { ok: false, code: 'busy' });
    assert.deepEqual(await close(), { ok: false, code: 'not-closable' });
    assert.equal(await api.verify(11, { id, pid: 42 }), false);
    intervene(state, bindings);
    release(hash);
    assert.deepEqual(await closing, { ok: false, code: 'changed' });
    assert.equal(api.navigating(), false);
    assert.deepEqual(state.posted, []);
  }
});

test('关闭请求发送失败或窗口一直存在不报成功，超时后允许重试且不会重复关闭复用句柄的新进程', async () => {
  const { state, api, bindings, close, popup } = await verifiedPopout();
  state.postClose = () => false;
  assert.deepEqual(await close(), { ok: false, code: 'failed' });
  state.postClose = () => true;
  assert.deepEqual(await close(), { ok: false, code: 'still-open' });
  assert.equal(api.navigating(), false);
  assert.ok(bindings.isPopout(11, 42));
  state.tick = () => { state.windows.set(11, { hash, pid: 88 }); };
  assert.deepEqual(await close(), { ok: true, title: popup.title });
  assert.equal(bindings.lookup(id), undefined);
  assert.deepEqual(await close(), { ok: false, code: 'not-closable' });
  assert.deepEqual(state.posted, [11, 11, 11]);
});

test('复用等待页头时清除绑定，迟到的核对结果不能重新登记原窗口', async () => {
  const { state, bindings, open } = await verifiedPopout();
  state.header = () => { bindings.forget(); return hash; };
  assert.deepEqual(await open(), changed);
  assert.equal(bindings.lookup(id), undefined);
  assert.equal(state.urls.length, 1);
});

test('还原动画期间句柄换了进程，不能激活新进程或继续弹窗', async () => {
  const { state, bindings, open } = await verifiedPopout();
  state.fg = 10;
  state.windows.get(11).minimized = true;
  state.tick = (ms) => { if (ms === 400) state.windows.set(11, { hash, pid: 88 }); };
  assert.deepEqual(await open(), changed);
  assert.equal(state.fg, 10);
  assert.equal(bindings.lookup(id), undefined);
  assert.equal(state.urls.length, 1);
});

test('关闭操作结束后才返回的旧输入核对结果作废，即使关闭失败且窗口未变', async () => {
  const { api, state, close } = await verifiedPopout();
  let release;
  state.header = () => new Promise((resolve) => { release = resolve; });
  const pending = api.verify(11, { id, pid: 42 });
  state.header = null;
  state.postClose = () => false;
  assert.deepEqual(await close(), { ok: false, code: 'failed' });
  release(hash);
  assert.equal(await pending, false);
  assert.equal(await api.verify(11, { id, pid: 42 }), true);
});

test('没有可用弹出控件时重新核对原页，下一次仍尝试弹出，不能把期间换到的其他聊天返回给手机', async () => {
  const { state, open, list } = fixture();
  assert.equal((await open()).hwnd, 10);
  assert.equal(state.invoked, 1);
  assert.equal(list()[0].open, false);
  state.invoke = () => { state.windows.get(10).hash = other; return false; };
  assert.deepEqual(await open(), changed);
  assert.equal(state.invoked, 2);
});

test('回退到原窗口核对页头时关闭再开启共享，迟到的核对结果不能恢复旧绑定', async () => {
  const { state, open, bindings } = fixture();
  state.invoke = () => {
    state.header = () => {
      state.enabled = false;
      bindings.forget();
      state.enabled = true;
      return hash;
    };
    return false;
  };
  assert.deepEqual(await open(), changed);
  assert.equal(state.invoked, 1);
  assert.equal(state.headers, 2);
  assert.equal(bindings.lookup(id), undefined);
});

test('输入重查前台、进程、索引、页头和授权，重连核对不抢前台，不接受伪造编号', async () => {
  const { api, state, open } = fixture();
  const binding = { id: (await open()).codexSession, pid: 42 };
  assert.ok(await api.verify(10, binding));
  assert.equal(await api.verify(10, { ...binding, id: 'codex:new' }), false);
  assert.equal(await api.verify(10, { ...binding, pid: 85 }), false);
  state.fg = 99;
  assert.equal(await api.verify(10, binding), false);
  assert.ok(await api.verify(10, binding, false));
  assert.equal(state.fg, 99);
  state.fg = 10;
  state.rows[1].title = state.rows[0].title;
  assert.equal(await api.verify(10, binding), false);
  state.rows.pop();
  state.windows.get(10).hash = other;
  assert.equal(await api.verify(10, binding), false);
  state.header = () => { state.fg = 99; return hash; };
  assert.equal(await api.verify(10, binding), false);
  state.header = () => { state.enabled = false; return hash; };
  state.fg = 10;
  assert.equal(await api.verify(10, binding), false);
});

test('桌面原卡临时导航和新建聊天不弹出或错误继承会话绑定', async () => {
  const { api, state } = fixture();
  const answer = await api.navigate(id, false, async (h) => ({ ok: true, hwnd: h }));
  assert.deepEqual(answer, { ok: true, hwnd: 10 });
  assert.equal((await api.navigate('codex:new', true)).codexSession, undefined);
  assert.equal(state.headers, 0);
  assert.equal(state.invoked, 0);
});

test('标题探测只传句柄，复用进程、按顺序返回，意外输出和退出都丢弃结果并能重启', async (t) => {
  const children = [];
  const probe = createProbe((shell, args, options) => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(),
      kill() { this.killed = true; } });
    children.push(child);
    assert.ok(options.windowsHide);
    assert.ok(args.at(-1).endsWith('codex-probe.ps1'));
    return child;
  });
  t.after(() => probe.close());
  assert.equal(await probe.header('10'), '');
  const first = probe.header(10), second = probe.header(11);
  assert.equal(children.length, 1);
  assert.equal(String(children[0].stdin.read(6)), '10\n11\n');
  children[0].stdout.write(hash + '\r\n\r\n');
  assert.deepEqual(await Promise.all([first, second]), [hash, '']);
  const bad = probe.header(12);
  children[0].stdout.write('unexpected\n');
  assert.equal(await bad, '');
  assert.ok(children[0].killed);
  const next = probe.header(13);
  children[1].emit('exit');
  assert.equal(await next, '');
});
