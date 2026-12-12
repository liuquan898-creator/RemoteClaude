'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { createPower, shutdownExe, restartArgs } = require('../power');

const WIN = { name: 'win32', features: { shutdown: true }, unsupportedCode: 'failed' };
const MAC = { name: 'darwin', features: { shutdown: false }, unsupportedCode: 'mac-unsupported' };

/** 假的 execFile：记下调用，按给的退出码回（0 是成功），绝不真的执行 */
function fakeExec(exitCode, stderr = '') {
  const calls = [];
  const fn = (file, args, opts, cb) => {
    calls.push({ file, args, opts });
    let err = null;
    if (exitCode !== 0) {
      err = new Error('Command failed');
      err.code = exitCode;
    }
    setImmediate(() => cb(err, '', stderr));
  };
  fn.calls = calls;
  return fn;
}

test('关机：执行 System32 下的 shutdown.exe（绝对路径），参数正好是 /s /f /t 5，不经 shell', async () => {
  const exec = fakeExec(0);
  const logs = [];
  const power = createPower({ platform: WIN, execFile: exec, env: { SystemRoot: 'D:\\Win' }, log: (m) => logs.push(m) });
  assert.equal(await power.shutdown(), true);
  assert.equal(exec.calls.length, 1);
  const { file, args, opts } = exec.calls[0];
  assert.equal(file, 'D:\\Win\\System32\\shutdown.exe');
  assert.ok(path.win32.isAbsolute(file));
  assert.deepEqual(args, ['/s', '/f', '/t', '5']);
  assert.notEqual(opts.shell, true);
  assert.equal(opts.windowsHide, true);
  assert.ok(logs.length > 0);
});

test('关机：SystemRoot 取不到时用 C:\\Windows', () => {
  assert.equal(shutdownExe({}), 'C:\\Windows\\System32\\shutdown.exe');
  assert.equal(shutdownExe({ SystemRoot: '  ' }), 'C:\\Windows\\System32\\shutdown.exe');
  assert.equal(shutdownExe({ SystemRoot: 'C:\\WINDOWS' }), 'C:\\WINDOWS\\System32\\shutdown.exe');
});

test('关机：已经安排了关机（1190）、正在关机（1115）也算成功', async () => {
  for (const code of [1190, 1115]) {
    const power = createPower({ platform: WIN, execFile: fakeExec(code), env: {}, log: () => {} });
    assert.equal(await power.shutdown(), true, `退出码 ${code}`);
  }
});

test('关机：别的退出码算失败，退出码和 stderr 写进日志', async () => {
  const logs = [];
  const power = createPower({ platform: WIN, execFile: fakeExec(5, '拒绝访问。'), env: {}, log: (m) => logs.push(m) });
  assert.equal(await power.shutdown(), false);
  assert.ok(logs.some((m) => m.includes('5') && m.includes('拒绝访问')), logs.join(' | '));
  // 程序起不来（没有数字退出码）也是失败
  const missing = (file, args, opts, cb) => {
    const err = new Error('spawn ENOENT');
    err.code = 'ENOENT';
    setImmediate(() => cb(err, '', ''));
  };
  assert.equal(await createPower({ platform: WIN, execFile: missing, env: {}, log: () => {} }).shutdown(), false);
  // execFile 直接抛异常也是失败，不能让 promise 一直挂着
  const throws = () => {
    throw new Error('boom');
  };
  assert.equal(await createPower({ platform: WIN, execFile: throws, env: {}, log: () => {} }).shutdown(), false);
});

test('关机：Mac 上不执行，回 mac-unsupported', async () => {
  const exec = fakeExec(0);
  const power = createPower({ platform: MAC, execFile: exec, env: {}, log: () => {} });
  assert.equal(await power.shutdown(), 'mac-unsupported');
  assert.equal(exec.calls.length, 0);
});

test('重启：执行同一个 shutdown.exe（绝对路径），参数正好是 /r /f /t 5，不经 shell', async () => {
  assert.deepEqual(restartArgs(), ['/r', '/f', '/t', '5']);
  const exec = fakeExec(0);
  const logs = [];
  const power = createPower({ platform: WIN, execFile: exec, env: { SystemRoot: 'D:\\Win' }, log: (m) => logs.push(m) });
  assert.equal(await power.restart(), true);
  assert.equal(exec.calls.length, 1);
  const { file, args, opts } = exec.calls[0];
  assert.equal(file, 'D:\\Win\\System32\\shutdown.exe');
  assert.ok(path.win32.isAbsolute(file));
  assert.deepEqual(args, ['/r', '/f', '/t', '5']);
  assert.notEqual(opts.shell, true);
  assert.equal(opts.windowsHide, true);
  assert.equal(opts.timeout, 15000);
  assert.ok(logs.some((m) => m.includes('重启')), logs.join(' | '));
});

test('重启：已经安排了关机或重启（1190）、正在关机（1115）也算成功，日志写明系统已经在关机或重启了', async () => {
  for (const code of [1190, 1115]) {
    const logs = [];
    const power = createPower({ platform: WIN, execFile: fakeExec(code), env: {}, log: (m) => logs.push(m) });
    assert.equal(await power.restart(), true, `退出码 ${code}`);
    assert.ok(logs.some((m) => m.includes('系统已经在关机或重启了')), logs.join(' | '));
  }
});

test('重启：别的退出码、程序起不来、execFile 抛异常都算失败', async () => {
  const logs = [];
  const power = createPower({ platform: WIN, execFile: fakeExec(5, '拒绝访问。'), env: {}, log: (m) => logs.push(m) });
  assert.equal(await power.restart(), false);
  assert.ok(logs.some((m) => m.includes('重启没有成功') && m.includes('5') && m.includes('拒绝访问')), logs.join(' | '));
  const missing = (file, args, opts, cb) => {
    const err = new Error('spawn ENOENT');
    err.code = 'ENOENT';
    setImmediate(() => cb(err, '', ''));
  };
  assert.equal(await createPower({ platform: WIN, execFile: missing, env: {}, log: () => {} }).restart(), false);
  const throws = () => {
    throw new Error('boom');
  };
  assert.equal(await createPower({ platform: WIN, execFile: throws, env: {}, log: () => {} }).restart(), false);
});

test('重启：Mac 上不执行，回 mac-unsupported', async () => {
  const exec = fakeExec(0);
  const power = createPower({ platform: MAC, execFile: exec, env: {}, log: () => {} });
  assert.equal(await power.restart(), 'mac-unsupported');
  assert.equal(exec.calls.length, 0);
});

test('关机：两个平台的 features 都标了 shutdown（Windows 有、Mac 没有）', () => {
  // 只读平台文件里的 features，不 require（会加载系统库）
  const fs = require('fs');
  const win = fs.readFileSync(path.join(__dirname, '..', 'platform', 'win32.js'), 'utf8');
  const mac = fs.readFileSync(path.join(__dirname, '..', 'platform', 'darwin', 'index.js'), 'utf8');
  assert.match(win, /\bshutdown: true,/);
  assert.match(mac, /\bshutdown: false,/);
});
