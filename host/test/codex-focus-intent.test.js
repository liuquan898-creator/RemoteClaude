'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// 在隔离的 VM 里走真实的信令处理和 preload，窗口、视频和 IPC 都在内存中模拟。
const source = (name) => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');
const preload = new vm.Script(source('preload.js'));
const renderer = new vm.Script(source('renderer.js') + `
  cfg = { codexDesktop: true, platform: 'win32' };
  ({ onMessage, peers, startCapture, disconnect, signal: async () => { stopped = false; await connect(); return ws; } })
`);
const tap = { type: 'select', hwnd: 42, unlock: true };
const select = { type: 'select', hwnd: 42 };
const open = { type: 'open-session', session: 'codex:abc', req: 'q' };
const create = { type: 'new-session', env: 'codex:new', req: 'n' };

function setup() {
  const focus = [], cancel = [], listeners = {};
  const state = { time: 0, opened: { ok: true, hwnd: 42 }, inputs: [], prepareCalls: [] };
  const noop = () => {};
  const window = { addEventListener: noop };
  const ipcRenderer = {
    on: (type, fn) => { listeners[type] = fn; },
    send(type, ...args) {
      if (type === 'rc:input') state.inputs.push(args);
      if (type === 'rc:focus-composer') focus.push(args);
      if (type === 'rc:cancel-composer') cancel.push(args[0]);
    },
    async invoke(type, hwnd, session) {
      if (type === 'rc:token') return 'test';
      if (type === 'rc:prepare') {
        state.prepareCalls.push({ hwnd, session });
        if (state.prepare) return state.prepare(hwnd);
        return { sourceId: String(hwnd), codex: hwnd === 42, codexPid: hwnd === 42 ? 112 : null };
      }
      if (type === 'rc:prepare-screen') return { sourceId: 'screen' };
      if (type === 'rc:open-session' || type === 'rc:new-session') return state.opened;
      if (type === 'rc:approval-answer') return { ok: true };
      return new Promise(noop); // 不启动登录、设置页等无关的异步任务
    },
  };
  const contextBridge = { exposeInMainWorld: (k, value) => { window[k] = value; } };
  preload.runInNewContext({ require: () => ({ contextBridge, ipcRenderer }) });
  class Peer {
    connectionState = 'new';
    addTransceiver() {
      return { sender: { getParameters: () => ({}), setParameters: noop, replaceTrack: () => state.replace?.() } };
    }
    createDataChannel() { return {}; }
    createOffer() { return {}; }
    setLocalDescription() {}
    close() { this.connectionState = 'closed'; }
  }
  const element = () => ({ addEventListener: noop, append: noop, classList: { add: noop, remove: noop }, textContent: '' });
  const api = renderer.runInNewContext({
    window, document: { getElementById: element, createElement: element },
    setInterval: noop, clearInterval: noop, setTimeout: noop, clearTimeout: noop,
    performance: { now: () => state.time }, RTCPeerConnection: Peer, WebSocket: class { static OPEN = 1; },
    navigator: { mediaDevices: { getUserMedia: async () => ({ getVideoTracks: () => [{}] }) } },
    RcCodexView: { focus: (s) => s, stop: noop, input: (_, ev) => ev }, RcHostCmd: { TILE_OPS: {} },
    RcStreamStats: { createRateLimit: () => ({ forget: noop }), timelineLine: noop, shouldNudge: noop },
  });
  const message = (msg, from = 'a') => api.onMessage({ ...msg, from });
  const connect = (id = 'a') => {
    const pc = api.peers.get(id).pc;
    pc.connectionState = 'connected';
    pc.onconnectionstatechange();
  };
  const lock = (locked) => listeners['rc:lock-state']({}, { locked });
  return { ...api, state, focus, cancel, message, connect, lock };
}

test('主动选择已打开的 Codex，建连或成功换轨后才激活一次，自动选择和重采集不聚焦', async () => {
  const f = setup();
  await f.message(tap);
  assert.deepEqual(f.focus, []);
  f.connect();
  f.connect();
  assert.deepEqual(f.focus, [['a', 42, true]]);
  await f.message(select);
  await f.startCapture('a', { hwnd: 42 });
  await f.message({ ...tap, hwnd: 77 });
  await f.message({ type: 'select', screen: 1, unlock: true });
  assert.equal(f.focus.length, 1);
  await f.message(tap);
  assert.deepEqual(f.focus[1], ['a', 42, true]);
  assert.deepEqual(f.cancel, ['a', 'a', 'a', 'a', 'a']);
});

test('历史、新建成功后只匹配同一控制端的下一次窗口选择，不强行激活', async () => {
  const f = setup();
  for (const msg of [open, create]) {
    await f.message(msg);
    await f.message(select, 'b');
    f.connect('b');
    await f.message(select);
    f.connect();
    await f.message(select);
  }
  assert.deepEqual(f.focus, [['a', 42, false], ['a', 42, false]]);
});

test('过期、取消、不同窗口、其他控制端导航或作答都使打开意图失效', async () => {
  for (const invalidate of [
    (f) => { f.state.time += 6000; },
    (f) => f.message({ type: 'stop' }),
    (f) => f.message({ type: 'viewer-leave', id: 'a' }),
    (f) => f.message({ ...select, hwnd: 77 }),
    (f) => f.message({ type: 'select', screen: 1 }),
    (f) => f.message(open, 'b'),
    (f) => f.message(create, 'b'),
    (f) => f.message({ type: 'approval-answer', id: 'answer' }, 'b'),
    (f) => f.disconnect(),
  ]) {
    const f = setup();
    await f.message(open);
    await invalidate(f);
    await f.message(select);
    f.connect();
    assert.deepEqual(f.focus, [], String(invalidate));
  }
});

test('打开失败、采集失败或换轨异常不留下可被下次连接消费的意图', async () => {
  const f = setup();
  f.state.opened = { ok: false, code: 'busy' };
  await f.message(open);
  await f.message(select);
  f.connect();
  f.state.prepare = () => { throw new Error('采集失败'); };
  await f.message(tap);
  f.state.prepare = null;
  f.state.replace = () => { throw new Error('换轨失败'); };
  await assert.rejects(f.message(tap), /换轨失败/);
  f.state.replace = null;
  await f.message(select);
  assert.deepEqual(f.focus, []);
});

test('在锁屏中选择或连接过程中锁屏、切换、断线都不补发聚焦', async () => {
  const f = setup();
  f.lock(true);
  await f.message(tap);
  f.lock(false);
  f.connect();
  for (const invalidate of [
    (g) => { g.lock(true); g.lock(false); },
    (g) => g.message(select),
    (g) => g.message({ type: 'approval-answer' }, 'b'),
    (g) => g.peers.get('a').dc.onclose(),
    async (g) => { (await g.signal()).onclose(); },
    (g) => { g.state.time += 6000; },
  ]) {
    await f.message({ type: 'stop' });
    await f.message(tap);
    await invalidate(f);
    f.connect();
  }
  assert.deepEqual(f.focus, []);
});

test('旧导航、选择异步完成时不能恢复已取消的聚焦', async () => {
  const f = setup();
  let finish;
  f.state.opened = new Promise((resolve) => { finish = resolve; });
  const first = f.message(open);
  await f.message({ type: 'approval-answer' }, 'b');
  finish({ ok: true, hwnd: 42 });
  await first;
  await f.message(select);
  f.connect();
  f.state.prepare = () => new Promise((resolve) => { finish = resolve; });
  const previous = f.message(tap);
  f.state.prepare = null;
  await f.message(select);
  finish({ sourceId: '42', codex: true });
  await previous;
  assert.deepEqual(f.focus, []);
});

test('替换失效连接的内部清理保留当前点击，旧连接迟到的关闭事件不取消它', async () => {
  const f = setup();
  await f.message(select);
  const old = f.peers.get('a');
  old.pc.connectionState = 'failed';
  await f.message(tap);
  old.pc.onconnectionstatechange();
  old.dc.onclose();
  f.connect();
  assert.deepEqual(f.focus, [['a', 42, true]]);
});

test('绑定只跟着对应的历史窗口、输入、重采集和重连，手选同一窗口和新建清空旧绑定', async () => {
  const f = setup();
  const session = 'codex:01234567-1234-1234-1234-000000000001';
  f.state.opened = { ok: true, hwnd: 42, codexSession: session };
  await f.message({ ...open, session });
  await f.message(select);
  const peer = f.peers.get('a');
  assert.equal(peer.binding.id, session);
  peer.dc.onmessage({ data: JSON.stringify({ t: 't', s: 'hello' }) });
  assert.equal(f.state.inputs[0][3].pid, 112);
  assert.equal(f.state.inputs[0][3].id, session);
  await f.startCapture('a', { hwnd: 42 });
  assert.equal(f.state.prepareCalls.at(-1).session, session);
  await f.message({ type: 'stop' });
  await f.message({ ...select, codexSession: session });
  assert.equal(f.peers.get('a').binding.id, session);
  await f.message(tap);
  assert.equal(f.peers.get('a').binding, null);
  await f.message({ ...select, codexSession: session });
  f.state.opened = { ok: true, hwnd: 42 };
  await f.message(create);
  await f.message(select);
  assert.equal(f.peers.get('a').binding, null);
});

test('会话核对失败、慢请求被新选择替换、等待期间离线时均不能采集旧窗口', async () => {
  const f = setup();
  const checked = { ...select, codexSession: 'codex:01234567-1234-1234-1234-000000000001' };
  f.state.prepare = () => ({ error: 'codex-changed' });
  await f.message(checked);
  assert.equal(f.peers.size, 0);
  for (const next of [{ ...tap, hwnd: 77 }, { type: 'viewer-leave', id: 'a' }]) {
    let finish;
    f.state.prepare = () => new Promise((resolve) => { finish = resolve; });
    const pending = f.message(checked);
    f.state.prepare = null;
    await f.message(next);
    finish({ sourceId: '42', codex: true, codexPid: 112 });
    await pending;
    assert.equal(f.peers.get('a')?.hwnd, next.hwnd);
  }
});
