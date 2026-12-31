'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createCodex } = require('../sessions/codex');
const { createWindowClosures } = require('../sessions/codex-closures');
const { createWindowSessions } = require('../sessions/codex-windows');
const { titleHash } = require('../sessions/codex-return');

const a = { id: '01999888-8888-7777-8888-111111111111', title: '调整窗口' };
const b = { id: '01999888-8888-7777-8888-222222222222', title: '检查手机' };
const label = 'Codex · ' + a.title;
const hash = titleHash(a);
const id = 'codex:' + a.id;
const offered = { id, hash, title: label };
const refused = { ok: false, code: 'not-closable' };
const changed = { ok: false, code: 'changed' };

function fixture() {
  const windows = new Map([
    [10, { pid: 42, independent: false, hash: titleHash(b), title: 'Codex · ' + b.title }],
    [11, { pid: 42, independent: true, hash, title: label, candidate: offered }],
  ]);
  const state = { enabled: true, posted: [], checks: [], rows: [a, b] };
  const native = {
    enumCodexWindows: () => [...windows].map(([hwnd, w]) => ({
      hwnd, pid: w.pid, minimized: !!w.minimized, title: 'ChatGPT',
    })),
    isCodexWindow: (h) => windows.has(h),
    windowPid: (h) => windows.get(h)?.pid,
    isIconic: (h) => !!windows.get(h)?.minimized,
    postClose(h) {
      state.posted.push(h);
      return state.postClose ? state.postClose(h) : windows.delete(h);
    },
  };
  const enabled = () => state.enabled;
  const isIndependent = (h, pid) => windows.get(h)?.pid === pid && windows.get(h).independent;
  const closures = createWindowClosures({
    native, enabled, isIndependent, isPending: (h) => windows.get(h).pending,
    candidate: (h) => windows.get(h).candidate,
  });
  const bindings = createWindowSessions({
    native, enabled, isIndependent,
    probe: {
      async header(h, preview) {
        state.checks.push([h, preview]);
        if (state.header) return state.header(h);
        return windows.get(h)?.hash;
      },
      async minimized(h) {
        state.checks.push([h, 'minimized']);
        if (state.minimized) return state.minimized(h);
        return windows.get(h)?.hash;
      },
    },
  });
  bindings.forWindow = (h) => h === 11 ? state.phone : undefined;
  const api = createCodex({ native, enabled: () => true, closures, bindings, wait: async () => {},
    log() {}, read: () => state.rows });
  function list(order = [...windows.keys()]) {
    const rows = order.map((hwnd) => ({
      hwnd, pid: windows.get(hwnd).pid, title: windows.get(hwnd).title, codex: true,
      minimized: !!windows.get(hwnd).minimized, closable: false,
    }));
    const result = closures.decorate(rows);
    assert.ok(rows.every((w) => !w.closable));
    for (const w of result) assert.ok(!('id' in w || 'source' in w || 'hash' in w));
    return result.filter((w) => w.closable).map((w) => w.hwnd);
  }
  const close = (h = 11, title = label) => api.closeWindow(h, title);
  return { api, closures, list, close, state, windows, main: windows.get(10), child: windows.get(11) };
}

test('手动或重启找回的子窗核对后可以关闭，已最小化的主窗仍在，点击只复核目标普通页头', async () => {
  const { list, close, state, windows, main, closures, child } = fixture();
  main.minimized = true;
  assert.deepEqual(await close(), refused);
  assert.deepEqual(list(), [11]);
  assert.deepEqual(await close(10, main.title), refused);
  child.candidate = undefined; // 标题显示缓存过期，列表还在
  assert.deepEqual(await close(), { ok: true, title: label });
  assert.deepEqual(state.checks, [[11, false]]);
  assert.deepEqual(state.posted, [11]);
  assert.deepEqual([...windows.keys()], [10]);
  windows.set(11, child);
  assert.equal(closures.forWindow(11, 42), undefined);
  assert.deepEqual(await close(), refused);
});

test('手机旧登记不能绕过列表，手机弹出的会话自动改名并刷新后按新标题关窗', async () => {
  const { api, list, close, state, child } = fixture();
  state.phone = { ...offered, hwnd: 11, pid: 42, source: 10 };
  assert.ok(api.windows().every((w) => !w.closable));
  assert.deepEqual(await close(), refused);
  assert.deepEqual(list(), [11]);
  const renamed = { ...a, title: '整理桌面' };
  state.rows[0] = renamed;
  child.title = 'Codex · ' + renamed.title;
  child.hash = titleHash(renamed);
  child.candidate = { title: child.title, hash: child.hash, id };
  assert.deepEqual(await close(), changed);
  assert.deepEqual(list(), [11]);
  assert.deepEqual(await close(), changed);
  assert.deepEqual(await close(11, child.title), { ok: true, title: child.title });
  assert.deepEqual(state.posted, [11]);
});

test('多个同会话副本按各自的完整显示名和句柄关闭，重新编号后旧请求无效', async () => {
  const { list, close, state, windows, child } = fixture();
  const second = label + '（窗口 2）', third = label + '（窗口 3）';
  child.title = second;
  windows.set(12, { ...child, title: third });
  assert.deepEqual(list(), [11, 12]);
  for (const title of [label, null, '', third]) assert.deepEqual(await close(11, title), changed);
  child.title = third;
  windows.get(12).title = second;
  assert.deepEqual(list([10, 12, 11]), [12, 11]);
  assert.deepEqual(await close(11, second), changed);
  assert.deepEqual(await close(12, second), { ok: true, title: second });
  assert.deepEqual([...windows.keys()], [10, 11]);
  assert.deepEqual(state.posted, [12]);
});

test('单独留下的子窗或多个未标记窗口并存时，只允许关闭已核验的独立窗', async () => {
  for (const change of [
    ({ windows }) => windows.delete(10),
    ({ windows, main }) => windows.set(12, { ...main }),
    ({ main }) => { main.pid++; },
    ({ main }) => { main.pending = true; },
    ({ main, child }) => Object.assign(main, { ...child, independent: false }),
  ]) {
    const f = fixture();
    change(f);
    assert.deepEqual(f.list(), [11], change.toString());
    for (const [h, w] of f.windows) if (h !== 11) assert.deepEqual(await f.close(h, w.title), refused);
    assert.deepEqual(await f.close(), { ok: true, title: label });
    assert.deepEqual(f.state.posted, [11]);
  }
});

test('等待页头期间主窗关闭或重开，不影响另一扇已登记的独立窗', async () => {
  const { state, windows, main, closures, list, close } = fixture();
  assert.deepEqual(list(), [11]);
  state.header = () => {
    windows.delete(10);
    closures.destroyed(10);
    list();
    windows.set(10, { ...main, pid: 85 });
    list();
    return hash;
  };
  assert.deepEqual(await close(), { ok: true, title: label });
  assert.deepEqual(state.posted, [11]);
});

test('最小化独立窗口只重读该窗口的最小化标题，不激活或还原', async () => {
  const { list, close, state, child, windows } = fixture();
  windows.delete(10);
  child.minimized = true;
  child.candidate = { ...offered, minimized: true };
  assert.deepEqual(list(), [11]);
  child.candidate = undefined; // 列表上的最小化标题显示缓存已过期
  assert.deepEqual(await close(), { ok: true, title: label });
  assert.deepEqual(state.checks, [[11, 'minimized']]);
  assert.deepEqual(state.posted, [11]);
  assert.equal(child.minimized, true);
});

test('最小化标题暂缺、换页、读取期间还原、窗口重建或索引变化都拒绝关闭', async () => {
  for (const change of [
    () => '',
    () => titleHash(b),
    ({ child }) => { child.minimized = false; return hash; },
    ({ child }) => { child.pid++; return hash; },
    ({ state }) => { state.rows = [b]; return hash; },
    ({ closures, list }) => { closures.destroyed(11); list(); return hash; },
  ]) {
    const f = fixture();
    f.child.minimized = true;
    f.child.candidate = { ...offered, minimized: true };
    assert.deepEqual(f.list(), [11]);
    f.state.minimized = () => change(f);
    assert.deepEqual(await f.close(), changed, change.toString());
    assert.deepEqual(f.state.checks, [[11, 'minimized']]);
    assert.deepEqual(f.state.posted, []);
  }
});

test('列表发出后最小化或还原要求刷新，刷新后按新状态核对', async () => {
  for (const minimized of [true, false]) {
    const { list, close, state, child } = fixture();
    child.minimized = minimized;
    child.candidate = { ...offered, minimized };
    assert.deepEqual(list(), [11]);
    child.minimized = !minimized;
    assert.deepEqual(await close(), changed);
    assert.deepEqual(state.checks, []);
    assert.deepEqual(state.posted, []);
    assert.deepEqual(list(), []); // 之前的标题核验不能沿用
    child.candidate = { ...offered, minimized: !minimized };
    assert.deepEqual(list(), [11]);
    assert.deepEqual(await close(), { ok: true, title: label });
    assert.deepEqual(state.checks, [[11, minimized ? false : 'minimized']]);
  }
});

test('缺失、存疑或不匹配的独立窗不显示入口，也不能直接关闭', async () => {
  for (const change of [
    ({ child }) => { child.independent = false; },
    ({ child }) => { child.pending = true; },
    ({ child }) => { child.minimized = true; },
    ({ child }) => { child.candidate = undefined; },
    ({ child }) => { child.candidate = { ...offered, id: 'codex:bad' }; },
    ({ child }) => { child.candidate = { ...offered, hash: titleHash(b) }; },
    ({ child }) => { child.title = label + '（窗口 9）'; },
    ({ state }) => { state.enabled = false; },
  ]) {
    const f = fixture();
    change(f);
    assert.deepEqual(f.list(), [], change.toString());
    assert.deepEqual(await f.close(), refused);
    assert.deepEqual(f.state.posted, []);
  }
});

test('等待页头时会话或窗口发生变化、共享中断等都中止关闭', async () => {
  for (const change of [
    ({ state }) => { state.enabled = false; },
    ({ state }) => { state.rows = [b]; },
    ({ state }) => { state.rows.push({ ...b, title: a.title }); },
    ({ child }) => { child.pid++; },
    ({ child }) => { child.minimized = true; },
    ({ child }) => { child.independent = false; },
    ({ child }) => { child.pending = true; },
    ({ closures, list }) => { closures.reset(); list(); },
    ({ closures, list }) => { closures.destroyed(11); list(); },
    ({ child, list }) => { child.candidate = undefined; list(); child.candidate = offered; list(); },
    ({ child, list }) => { child.title = label + '（窗口 2）'; list(); },
  ]) {
    const f = fixture();
    f.list();
    f.state.header = () => { change(f); return hash; };
    assert.deepEqual(await f.close(), changed, change.toString());
    assert.deepEqual(f.state.posted, []);
  }
});

test('列表相同的刷新保留进行中的核对，拒绝并发关闭或导航，切换聊天后严格页头不通过', async () => {
  const { api, list, close, state, child } = fixture();
  list();
  child.hash = titleHash(b);
  assert.deepEqual(await close(), changed);
  assert.deepEqual(state.posted, []);
  child.hash = hash;
  let release;
  state.header = () => new Promise((resolve) => { release = resolve; });
  const closing = close();
  assert.deepEqual(list(), [11]);
  assert.deepEqual(await close(), refused);
  assert.deepEqual(await api.navigate(id, false), { ok: false, code: 'busy' });
  release(hash);
  assert.deepEqual(await closing, { ok: true, title: label });
  assert.deepEqual(state.posted, [11]);
});
