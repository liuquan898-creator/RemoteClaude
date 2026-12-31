'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../win32.js'), 'utf8');

// 只模拟 DLL 调用，保留实际 Windows 窗口白名单检查。测试不写入桌面窗口。
function fixture() {
  const state = { pid: 42, closed: [], writes: [], props: new Map() };
  function wide(buf, s) {
    for (let i = 0; i < s.length; i++) buf[i] = s.charCodeAt(i);
    return s.length;
  }
  const api = {
    OpenProcess: () => 123,
    CloseHandle: (h) => state.closed.push(h),
    GetProcessTimes: (_, created) => { created[0] = 134431552001239999n; return true; },
    IsWindowVisible: () => true,
    GetAncestor: (h) => h,
    GetWindow: () => 0,
    GetClassNameW: (_, buf) => wide(buf, 'Chrome_WidgetWin_1'),
    GetWindowThreadProcessId: (_, out) => { out[0] = state.pid; return 1; },
    GetPackageFamilyName: (_, size, buf) => { size[0] = wide(buf, 'OpenAI.Codex_2p2nqsd0c76g0') + 1; return 0; },
    QueryFullProcessImageNameW: (_, flags, buf, size) => { size[0] = wide(buf, 'C:\\app\\ChatGPT.exe'); return true; },
    SetPropW: (hwnd, key, value) => {
      state.writes.push([hwnd, key, value]);
      state.props.set(hwnd + key, BigInt(value));
      return true;
    },
    GetPropW: (hwnd, key) => state.props.get(hwnd + key) || 0n,
  };
  function load() {
    const koffi = {
      struct() {}, union() {}, array() {}, proto() {}, sizeof() { return 1; },
      load: () => ({ func(decl) {
        const name = /__stdcall (\w+)\(/.exec(decl)[1];
        return (...args) => api[name](...args);
      } }),
    };
    const mod = { exports: {} };
    vm.runInNewContext(source, { module: mod, require(name) {
      if (name === 'path') return path;
      if (name === 'koffi') return koffi;
      throw new Error(name);
    } });
    return mod.exports;
  }
  return { state, api, load, native: load() };
}

test('GetProcessTimes 按 100 纳秒换算 Unix 毫秒，失败及异常均释放句柄', () => {
  const { native, api, state } = fixture();
  assert.equal(native.processStartedAt(42), Number(134431552001239999n / 10000n) - 11644473600000);
  api.GetProcessTimes = () => false;
  assert.equal(native.processStartedAt(42), 0);
  api.GetProcessTimes = () => { throw new Error('no process'); };
  assert.equal(native.processStartedAt(42), 0);
  api.OpenProcess = () => 0;
  assert.equal(native.processStartedAt(42), 0);
  assert.deepEqual(state.closed, [123, 123, 123]);
});

test('平铺标记只保存 PID，被控端重新加载可识别原窗口，窗口销毁或进程变化后失效', () => {
  const { state, native, load } = fixture();
  assert.equal(native.isCodexTiled(10, 42), false);
  assert.equal(native.markCodexTiled(10, 42), true);
  assert.deepEqual(state.writes, [[10, 'RemoteClaude.Codex.Tiled.v1', 42]]);
  const restarted = load();
  assert.equal(restarted.isCodexTiled(10, 42), true);
  assert.equal(restarted.isCodexTiled(11, 42), false);
  state.pid = 43;
  assert.equal(restarted.isCodexTiled(10, 42), false);
  assert.equal(restarted.isCodexTiled(10, 43), false);
  state.pid = 42;
  state.props.clear();
  assert.equal(restarted.isCodexTiled(10, 42), false);
});

test('不标记无效参数、其他进程、隐藏窗、嵌套子控件、对话框、假冒同名进程或非 Codex 包', () => {
  const { state, native } = fixture();
  for (const invalid of [0, -1, 3.14, '42', NaN, null, 2 ** 54]) {
    assert.equal(native.markCodexTiled(invalid, 42), false);
    assert.equal(native.markCodexTiled(10, invalid), false);
    assert.equal(native.processStartedAt(invalid), 0);
  }
  assert.equal(native.markCodexTiled(10, 2 ** 32 + 42), false);
  assert.equal(native.markCodexTiled(10, 43), false);
  assert.deepEqual(state.writes, []);
  for (const [name, value] of Object.entries({
    IsWindowVisible: false, GetAncestor: 11, GetWindow: 9, GetClassNameW: 0,
    GetPackageFamilyName: 1, QueryFullProcessImageNameW: false, OpenProcess: 0,
  })) {
    const f = fixture();
    f.api[name] = () => value;
    f.api.GetPropW = () => 42;
    assert.equal(f.native.markCodexTiled(10, 42), false, name);
    assert.equal(f.native.isCodexTiled(10, 42), false, name);
    assert.equal(f.state.writes.length, 0);
  }
});

test('写入被拒、读回不符或过程中 HWND 换进程均不能报告标记成功', () => {
  const { api, native, state } = fixture();
  api.SetPropW = () => false;
  assert.equal(native.markCodexTiled(10, 42), false);
  api.SetPropW = () => true;
  assert.equal(native.markCodexTiled(10, 42), false);
  api.GetPropW = () => { throw new Error('access denied'); };
  assert.equal(native.isCodexTiled(10, 42), false);
  api.GetPropW = () => 42;
  api.SetPropW = () => { state.pid = 43; return true; };
  assert.equal(native.markCodexTiled(10, 42), false);
});

test('Windows 真实调用仅查询当前测试进程启动时间', { skip: process.platform !== 'win32' }, () => {
  const { processStartedAt } = require('../win32');
  const started = processStartedAt(process.pid);
  assert.ok(started > 0 && started <= Date.now());
  assert.ok(Math.abs(Date.now() - started - process.uptime() * 1000) < 30000);
});
