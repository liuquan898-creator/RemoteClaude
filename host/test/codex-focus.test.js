'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const { createComposerFocus, runFocus } = require('../sessions/codex-focus');

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function setup(initial = {}) {
  const s = { front: 42, pid: 123, activations: [], runs: [], ...initial };
  const native = {
    foreground: () => s.front,
    isFront: (hwnd) => hwnd === s.front || !!s.owned,
    windowPid: () => s.pid,
    isIconic: () => !!s.minimized,
  };
  s.focus = createComposerFocus({
    native,
    accepts: (hwnd) => hwnd === 42 && !s.disabled,
    locked: () => !!s.locked,
    activate(hwnd) {
      s.activations.push(hwnd);
      if (s.activate) return s.activate(hwnd);
      s.front = hwnd;
      return true;
    },
    run(hwnd, pid, signal) {
      const task = deferred();
      s.runs.push({ hwnd, pid, signal, ...task });
      return s.run ? s.run() : task.promise;
    },
  });
  return s;
}

test('只等待同一控制端同一窗口的首批文字和按键，移动指针不抢焦点', async () => {
  const { focus, runs, activations } = setup();
  focus.start('a', 42, true);
  assert.deepEqual(activations, []);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].hwnd, 42);
  assert.equal(runs[0].pid, 123);
  const wait = focus.beforeInput('a', 42, 't');
  assert.ok(wait instanceof Promise);
  assert.equal(focus.beforeInput('b', 17, 'm'), undefined);
  assert.equal(focus.beforeInput('a', 42, 'k'), wait);
  let settled = false;
  wait.then(() => { settled = true; });
  await Promise.resolve();
  assert.equal(settled, false);
  runs[0].resolve({ ok: true });
  await wait;
  assert.equal(runs[0].signal.aborted, false);
  assert.equal(focus.beforeInput('a', 42, 't'), undefined);
});

test('非目标窗口、无效进程、锁屏、最小化或弹出附属对话框不聚焦', () => {
  for (const state of [{ disabled: true }, { locked: true }, { minimized: true }, { pid: 0 },
    { pid: 1.5 }, { pid: 0x80000000 }, { front: 3, owned: true }]) {
    const { focus, runs, activations } = setup(state);
    focus.start('a', 42, true);
    assert.equal(focus.beforeInput('a', 42, 't'), undefined);
    assert.deepEqual(activations, []);
    assert.deepEqual(runs, []);
  }
  const { focus, runs, activations } = setup({ front: 3 });
  for (const hwnd of [null, '42', 0, 17]) focus.start('a', hwnd, true);
  for (const allow of [undefined, false, 1, 'true']) focus.start('a', 42, allow);
  assert.deepEqual(activations, []);
  assert.deepEqual(runs, []);
});

test('只有明确许可才会激活，等待激活后重验前台、进程和开关', async () => {
  for (const changed of [{}, { pid: 999 }, { locked: true }, { minimized: true },
    { disabled: true }, { front: 3 }, { activated: false }]) {
    const activation = deferred();
    const s = setup({ front: 3, activate: () => activation.promise, run: () => ({ ok: true }) });
    s.focus.start('a', 42, true);
    const wait = s.focus.beforeInput('a', 42, 'k');
    assert.ok(wait instanceof Promise);
    assert.deepEqual(s.activations, [42]);
    assert.deepEqual(s.runs, []);
    Object.assign(s, { front: 42 }, changed);
    activation.resolve(s.activated !== false);
    await wait;
    assert.equal(s.runs.length, Object.keys(changed).length ? 0 : 1);
  }
});

test('另一控制端或目标的输入、点击、滚动和触摸立即取消，脚本未退出也能放行', async () => {
  for (const [viewer, hwnd, t] of [['b', 42, 'k'], ['a', 8, 't'], ['a', 'screen:1', 't'],
    ...['d', 'u', 'pt', 'w', 'ps', 'pm', 'pe'].map((type) => ['a', 42, type])]) {
    const { focus, runs } = setup();
    focus.start('a', 42, false);
    const wait = focus.beforeInput('a', 42, 't');
    assert.equal(focus.beforeInput(viewer, hwnd, t), undefined);
    assert.equal(runs[0].signal.aborted, true);
    await wait;
    assert.equal(focus.beforeInput('a', 42, 'k'), undefined);
  }
});

test('新的聚焦请求替代旧请求，旧任务完成或其他控制端断开不会误取消', async () => {
  const { focus, runs } = setup();
  focus.start('a', 42, false);
  const first = focus.beforeInput('a', 42, 'k');
  focus.start('b', 42, false);
  await first;
  assert.equal(runs[0].signal.aborted, true);
  const second = focus.beforeInput('b', 42, 't');
  runs[0].resolve();
  await Promise.resolve();
  focus.cancel('a');
  assert.equal(runs[1].signal.aborted, false);
  assert.equal(focus.beforeInput('b', 42, 't'), second);
  focus.cancel('b');
  await second;
  assert.equal(runs[1].signal.aborted, true);
});

test('激活期间被取消，即使同一窗口又回到前台也不执行旧聚焦', async () => {
  const activation = deferred();
  const s = setup({ front: 3, activate: () => activation.promise });
  s.focus.start('a', 42, true);
  const wait = s.focus.beforeInput('a', 42, 't');
  s.focus.cancel();
  await wait;
  s.front = 42;
  activation.resolve(true);
  await Promise.resolve();
  assert.deepEqual(s.runs, []);
});

test('激活或脚本异常不会阻断输入队列', async () => {
  const fail = async () => { throw new Error('failed'); };
  for (const opts of [{ front: 3, activate: fail }, { run: fail }, { run: () => { throw new Error('sync'); } }]) {
    const { focus } = setup(opts);
    focus.start('a', 42, true);
    await focus.beforeInput('a', 42, 't');
    assert.equal(focus.beforeInput('a', 42, 'k'), undefined);
  }
});

test('整体超时自动放行，激活和脚本都不能无限占用输入队列', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const opts of [{ front: 3, activate: () => deferred().promise }, {}]) {
    const { focus, runs } = setup(opts);
    focus.start('a', 42, true);
    const wait = focus.beforeInput('a', 42, 'k');
    assert.ok(wait instanceof Promise);
    t.mock.timers.tick(5000);
    await wait;
    if (runs.length) assert.equal(runs[0].signal.aborted, true);
    assert.equal(focus.beforeInput('a', 42, 't'), undefined);
  }
});

test('脚本包装器仅传入窗口、进程号和取消信号，脚本异常不泄漏输出', async (t) => {
  const controller = new AbortController();
  const calls = [];
  let output = '{"ok":true,"code":"focused"}\r\n';
  t.mock.method(childProcess, 'execFile', (file, args, options, callback) => {
    calls.push({ file, args, options });
    callback(null, output);
  });
  assert.equal((await runFocus(42, 0, controller.signal)).ok, false);
  assert.equal((await runFocus(-1, 123, controller.signal)).ok, false);
  assert.equal((await runFocus(42, 123, AbortSignal.abort())).ok, false);
  assert.deepEqual(calls, []);
  const result = await runFocus(42, 123, controller.signal);
  if (process.platform !== 'win32') {
    assert.deepEqual(calls, []);
    assert.equal(result.ok, false);
    return;
  }
  assert.deepEqual(result, { ok: true, code: 'focused' });
  const { file, args, options } = calls[0];
  assert.match(file, /powershell\.exe$/i);
  assert.match(args[args.indexOf('-File') + 1], /[\\/]sessions[\\/]codex-focus\.ps1$/);
  assert.deepEqual(args.slice(-4), ['-WindowHandle', '42', '-ProcessId', '123']);
  assert.equal(options.timeout, 4000);
  assert.equal(options.signal, controller.signal);
  assert.equal(options.windowsHide, true);
  output = '{"ok":false,"code":"not-found"}';
  assert.deepEqual(await runFocus(42, 123, controller.signal), { ok: false, code: 'not-found' });
  output = 'invalid response';
  assert.deepEqual(await runFocus(42, 123, controller.signal), { ok: false, code: 'failed' });
});
