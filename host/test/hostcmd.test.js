'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { run, stateMessage, TILE_OPS } = require('../hostcmd');

/** 假的主进程接口：记下收到的调用，按给定的值回答 */
function fakeBridge({ tile = true, lock = true, unlock = null, privacyOk = true, shutdown = true, restart = true } = {}) {
  const calls = [];
  return {
    calls,
    tile: async (op) => (calls.push(['tile', op]), tile),
    lockNow: async () => (calls.push(['lock']), lock),
    unlockEnc: async (enc, privacy, save) => {
      const call = ['unlock', enc];
      if (privacy !== undefined || save !== undefined) call.push(privacy);
      if (save !== undefined) call.push(save);
      calls.push(call);
      return unlock;
    },
    unlockSaved: async (privacy) => (calls.push(['unlock-saved', privacy]), unlock),
    forgetPassword: async () => (calls.push(['forget']), true),
    setPrivacy: async (on) => (calls.push(['privacy', on]), privacyOk),
    controlRelease: (viewerId) => calls.push(['release', viewerId]),
    shutdown: async () => (calls.push(['shutdown']), shutdown),
    restart: async () => (calls.push(['restart']), restart),
  };
}

const quiet = () => {};

test('电脑状态消息：锁屏、平铺，公钥还没好时不带 key', () => {
  assert.deepEqual(stateMessage('v1', { locked: true, unlock: true }, { available: true, paused: false }, 'KEY'), {
    type: 'host-state',
    to: 'v1',
    lock: { locked: true, unlock: true },
    tile: { available: true, paused: false },
    privacy: false,
    key: 'KEY',
  });
  assert.deepEqual(stateMessage('v1', null, undefined, null), {
    type: 'host-state',
    to: 'v1',
    lock: { locked: false, unlock: false },
    tile: { available: false, paused: false },
    privacy: false,
  });
  // 隐私屏开着（docs/11 第 4.4 节）
  assert.equal(stateMessage('v1', null, null, null, true).privacy, true);
});

test('电脑状态消息：解锁服务核实不过（要重新安装）时 lock 带 untrusted，其余时候不带', () => {
  const tile = { available: false, paused: false };
  assert.deepEqual(stateMessage('v1', { locked: true, unlock: false, untrusted: true }, tile).lock, { locked: true, unlock: false, untrusted: true });
  assert.deepEqual(stateMessage('v1', { locked: true, unlock: false, untrusted: false }, tile).lock, { locked: true, unlock: false });
  // 能解锁时 untrusted 没有意义，不带
  assert.deepEqual(stateMessage('v1', { locked: false, unlock: true, untrusted: true }, tile).lock, { locked: false, unlock: true });
});

test('电脑状态消息：有记下的解锁密码、解锁服务能用时 lock 带 saved（docs/06"记住解锁密码"）', () => {
  const tile = { available: false, paused: false };
  assert.deepEqual(stateMessage('v1', { locked: true, unlock: true, saved: true }, tile).lock, { locked: true, unlock: true, saved: true });
  assert.deepEqual(stateMessage('v1', { locked: true, unlock: false, saved: true }, tile).lock, { locked: true, unlock: false }, '解锁服务用不了时不带');
  assert.deepEqual(stateMessage('v1', { locked: true, unlock: true, saved: false }, tile).lock, { locked: true, unlock: true });
});

test('平铺的四个操作交给主进程；没带 req 就不回执', async () => {
  for (const op of Object.keys(TILE_OPS)) {
    const b = fakeBridge();
    assert.equal(await run({ type: 'host-cmd', from: 'v1', op }, b, quiet), null);
    assert.deepEqual(b.calls, [['tile', op]]);
  }
  assert.deepEqual(Object.keys(TILE_OPS), ['arrange', 'raise', 'pause', 'resume']);
});

test('带了 req 就回执；平铺没在运行时回 unavailable', async () => {
  assert.deepEqual(await run({ from: 'v1', op: 'arrange', req: 'r1' }, fakeBridge(), quiet), {
    type: 'host-cmd-result',
    to: 'v1',
    req: 'r1',
    op: 'arrange',
    ok: true,
  });
  assert.deepEqual(await run({ from: 'v1', op: 'pause', req: 'r2' }, fakeBridge({ tile: false }), quiet), {
    type: 'host-cmd-result',
    to: 'v1',
    req: 'r2',
    op: 'pause',
    ok: false,
    code: 'unavailable',
  });
});

test('锁定', async () => {
  const b = fakeBridge();
  assert.equal(await run({ from: 'v1', op: 'lock' }, b, quiet), null);
  assert.deepEqual(b.calls, [['lock']]);
  const r = await run({ from: 'v1', op: 'lock', req: 'r' }, fakeBridge({ lock: false }), quiet);
  assert.deepEqual([r.ok, r.code], [false, 'failed']);
});

test('解锁：密文原样交给主进程，回执带主进程给的错误码', async () => {
  const ok = fakeBridge({ unlock: null });
  assert.deepEqual(await run({ from: 'v1', op: 'unlock', req: 'u1', enc: 'QUJD' }, ok, quiet), {
    type: 'host-cmd-result',
    to: 'v1',
    req: 'u1',
    op: 'unlock',
    ok: true,
  });
  assert.deepEqual(ok.calls, [['unlock', 'QUJD']]);

  const bad = await run({ from: 'v1', op: 'unlock', req: 'u2', enc: 'QUJD' }, fakeBridge({ unlock: 'still-locked' }), quiet);
  assert.deepEqual([bad.ok, bad.code], [false, 'still-locked']);

  // 没带密文或者不是字符串：交给主进程的是空串，由它拒绝
  const none = fakeBridge({ unlock: 'bad-key' });
  await run({ from: 'v1', op: 'unlock', req: 'u3', enc: { evil: 1 } }, none, quiet);
  assert.deepEqual(none.calls, [['unlock', '']]);
});

test('解锁时带上 privacy（要不要先盖隐私屏），原样交给主进程，由它只认 true、false', async () => {
  const b = fakeBridge();
  await run({ from: 'v1', op: 'unlock', enc: 'QUJD', privacy: false }, b, quiet);
  await run({ from: 'v1', op: 'unlock', enc: 'QUJD', privacy: true }, b, quiet);
  assert.deepEqual(b.calls, [['unlock', 'QUJD', false], ['unlock', 'QUJD', true]]);
});

test('解锁带 save（解开后记不记住）原样交给主进程；saved 为 true 时用记下的密码，不看密文；忘掉记下的密码', async () => {
  const b = fakeBridge();
  await run({ from: 'v1', op: 'unlock', enc: 'QUJD', privacy: true, save: true }, b, quiet);
  await run({ from: 'v1', op: 'unlock', enc: 'QUJD', save: false }, b, quiet);
  await run({ from: 'v1', op: 'unlock', enc: 'QUJD', saved: true, privacy: false }, b, quiet);
  await run({ from: 'v1', op: 'unlock', enc: 'QUJD', saved: 'yes' }, b, quiet);
  assert.deepEqual(b.calls, [
    ['unlock', 'QUJD', true, true],
    ['unlock', 'QUJD', undefined, false],
    ['unlock-saved', false],
    ['unlock', 'QUJD'],
  ]);
  const wrong = await run({ from: 'v1', op: 'unlock', req: 'u9', saved: true }, fakeBridge({ unlock: 'saved-wrong' }), quiet);
  assert.deepEqual([wrong.ok, wrong.code], [false, 'saved-wrong']);

  const f = fakeBridge();
  assert.equal((await run({ from: 'v1', op: 'forget-password', req: 'f1' }, f, quiet)).ok, true);
  assert.deepEqual(f.calls, [['forget']]);
});

test('开、关隐私屏：交给主进程；on 不是布尔值回 bad-request，什么都不做', async () => {
  const b = fakeBridge();
  assert.equal((await run({ from: 'v1', op: 'privacy', req: 'p1', on: true }, b, quiet)).ok, true);
  assert.equal((await run({ from: 'v1', op: 'privacy', req: 'p2', on: false }, b, quiet)).ok, true);
  assert.deepEqual(b.calls, [['privacy', true], ['privacy', false]]);
  const bad = await run({ from: 'v1', op: 'privacy', req: 'p3', on: 'yes' }, b, quiet);
  assert.deepEqual([bad.ok, bad.code], [false, 'bad-request']);
  assert.equal(b.calls.length, 2);
  const failed = await run({ from: 'v1', op: 'privacy', req: 'p4', on: true }, fakeBridge({ privacyOk: false }), quiet);
  assert.deepEqual([failed.ok, failed.code], [false, 'failed']);
});

test('日志里不出现密文', async () => {
  const lines = [];
  await run({ from: 'v1', op: 'unlock', req: 'u1', enc: 'SECRET-CIPHERTEXT' }, fakeBridge(), (l) => lines.push(l));
  assert.ok(lines.length > 0);
  assert.ok(!lines.join('\n').includes('SECRET-CIPHERTEXT'));
});

test('结束控制：交给主进程，带了 req 就回执成功', async () => {
  const b = fakeBridge();
  const logs = [];
  assert.deepEqual(await run({ from: 'v1', op: 'release', req: 'r1' }, b, (m) => logs.push(m)), {
    type: 'host-cmd-result',
    to: 'v1',
    req: 'r1',
    op: 'release',
    ok: true,
  });
  assert.deepEqual(b.calls, [['release', 'v1']]);
  assert.ok(logs.some((m) => m.includes('结束控制')), logs.join(' | '));
  assert.equal(await run({ from: 'v2', op: 'release' }, b, quiet), null);
  assert.deepEqual(b.calls.at(-1), ['release', 'v2']);
});

test('不认识的操作什么都不做，带了 req 回 bad-op；req、op 太长会截短', async () => {
  const b = fakeBridge();
  assert.equal(await run({ from: 'v1', op: 'format-c' }, b, quiet), null);
  assert.equal(await run({ from: 'v1', op: 123 }, b, quiet), null);
  assert.equal(await run({ from: 'v1' }, b, quiet), null);
  assert.deepEqual(b.calls, []);
  const r = await run({ from: 'v1', op: 'x'.repeat(50), req: 'r'.repeat(100) }, b, quiet);
  assert.deepEqual([r.ok, r.code, r.op.length, r.req.length], [false, 'bad-op', 20, 40]);
  // 原型上的名字不能当成操作
  assert.equal((await run({ from: 'v1', op: 'constructor', req: 'r' }, b, quiet)).code, 'bad-op');
  assert.deepEqual(b.calls, []);
});

/** 新建环境用的假接口（docs/07 第 9 节） */
function envBridge({ list, mk, env } = {}) {
  const calls = [];
  return {
    calls,
    listDirs: async (p, opts) => (calls.push(opts ? ['list', p, opts] : ['list', p]), list || { ok: true, path: p, parent: '', dirs: ['a'], more: false, trusted: false, envs: [] }),
    makeDir: async (p, n) => (calls.push(['mkdir', p, n]), mk || { ok: true, path: p + '\\' + n }),
    newEnv: async (f, n, t) => (calls.push(['env', f, n, t]), env || { ok: true, hwnd: 42, title: '新会话', env: n || 'x', envOk: true, trustPending: false }),
  };
}

test('列目录带 files（下载文件用）：只认 true，交给主进程连文件一起列', async () => {
  const b = envBridge({ list: { ok: true, path: 'F:\\Work', parent: 'F:\\', dirs: [], more: false, trusted: false, envs: [], files: [{ name: 'a.txt', size: 3, mtime: 1 }], moreFiles: false } });
  const r = await run({ from: 'v1', op: 'list-dirs', req: 'd1', path: 'F:\\Work', files: true }, b, quiet);
  assert.deepEqual(b.calls.at(-1), ['list', 'F:\\Work', { files: true }]);
  assert.deepEqual(r.files, [{ name: 'a.txt', size: 3, mtime: 1 }]);
  assert.equal(r.moreFiles, false);
  await run({ from: 'v1', op: 'list-dirs', req: 'd2', path: 'F:\\Work', files: 'yes' }, b, quiet);
  assert.deepEqual(b.calls.at(-1), ['list', 'F:\\Work']);
  const off = await run({ from: 'v1', op: 'list-dirs', req: 'd3', path: 'F:\\Work', files: true }, envBridge({ list: { ok: false, code: 'download-off' } }), quiet);
  assert.deepEqual([off.ok, off.code], [false, 'download-off']);
});

test('列目录：结果原样带回（去掉 ok），出错回 code；不带 req 什么都不做', async () => {
  const b = envBridge();
  assert.deepEqual(await run({ from: 'v1', op: 'list-dirs', req: 'd1', path: 'F:\\Work' }, b, quiet), {
    type: 'host-cmd-result',
    to: 'v1',
    req: 'd1',
    op: 'list-dirs',
    ok: true,
    path: 'F:\\Work',
    parent: '',
    dirs: ['a'],
    more: false,
    trusted: false,
    envs: [],
  });
  // 不带 path 是最上一层
  await run({ from: 'v1', op: 'list-dirs', req: 'd2' }, b, quiet);
  assert.deepEqual(b.calls.at(-1), ['list', '']);
  assert.equal(await run({ from: 'v1', op: 'list-dirs', path: 'F:\\' }, b, quiet), null);
  assert.equal((await run({ from: 'v1', op: 'list-dirs', req: 'd3', path: 5 }, b, quiet)).code, 'bad-request');
  const nf = await run({ from: 'v1', op: 'list-dirs', req: 'd4', path: 'F:\\x' }, envBridge({ list: { ok: false, code: 'not-found' } }), quiet);
  assert.deepEqual([nf.ok, nf.code, nf.dirs], [false, 'not-found', undefined]);
  assert.equal(b.calls.length, 2);
});

test('建文件夹：回新文件夹的路径，参数不对回 bad-request，失败带原因', async () => {
  const b = envBridge();
  const r = await run({ from: 'v1', op: 'mkdir', req: 'm1', path: 'F:\\Work', name: '新项目' }, b, quiet);
  assert.deepEqual([r.ok, r.path], [true, 'F:\\Work\\新项目']);
  assert.deepEqual(b.calls, [['mkdir', 'F:\\Work', '新项目']]);
  assert.equal((await run({ from: 'v1', op: 'mkdir', req: 'm2', path: 'F:\\Work' }, b, quiet)).code, 'bad-request');
  const ex = await run({ from: 'v1', op: 'mkdir', req: 'm3', path: 'F:\\Work', name: 'a' }, envBridge({ mk: { ok: false, code: 'exists' } }), quiet);
  assert.deepEqual([ex.ok, ex.code], [false, 'exists']);
});

test('新建环境：信任只认 true，回会话窗口和环境名', async () => {
  const b = envBridge();
  const logs = [];
  const r = await run({ from: 'v1', op: 'new-env', req: 'e1', folder: 'F:\\Work\\新项目', name: '新项目', trust: true }, b, (m) => logs.push(m));
  assert.deepEqual(r, {
    type: 'host-cmd-result',
    to: 'v1',
    req: 'e1',
    op: 'new-env',
    ok: true,
    hwnd: 42,
    title: '新会话',
    env: '新项目',
    envOk: true,
    trustPending: false,
  });
  assert.deepEqual(b.calls, [['env', 'F:\\Work\\新项目', '新项目', true]]);
  assert.ok(logs.some((m) => m.includes('已确认信任')), logs.join(' | '));
  await run({ from: 'v1', op: 'new-env', req: 'e2', folder: 'F:\\Work', trust: 'yes' }, b, quiet);
  assert.deepEqual(b.calls.at(-1), ['env', 'F:\\Work', '', false]);
  assert.equal((await run({ from: 'v1', op: 'new-env', req: 'e3' }, b, quiet)).code, 'bad-request');
  assert.equal((await run({ from: 'v1', op: 'new-env', req: 'e4', folder: 'F:\\Work', name: 7 }, b, quiet)).code, 'bad-request');
  assert.equal(await run({ from: 'v1', op: 'new-env', folder: 'F:\\Work' }, b, quiet), null);
  const taken = await run({ from: 'v1', op: 'new-env', req: 'e5', folder: 'F:\\Work' }, envBridge({ env: { ok: false, code: 'name-taken' } }), quiet);
  assert.deepEqual([taken.ok, taken.code, taken.hwnd], [false, 'name-taken', undefined]);
});

test('主进程回错误码（Mac 版不支持的功能回 mac-unsupported，docs/12）：照原样回给控制端；回 true、false 时和以前一样', async () => {
  const mac = fakeBridge({ tile: 'mac-unsupported', lock: true, privacyOk: 'mac-unsupported' });
  const tile = await run({ type: 'host-cmd', op: 'arrange', req: 't1', from: 'v1' }, mac, quiet);
  assert.deepEqual(tile, { type: 'host-cmd-result', to: 'v1', req: 't1', op: 'arrange', ok: false, code: 'mac-unsupported' });
  const privacy = await run({ type: 'host-cmd', op: 'privacy', on: true, req: 'p1', from: 'v1' }, mac, quiet);
  assert.equal(privacy.code, 'mac-unsupported');
  const unlock = await run({ type: 'host-cmd', op: 'unlock', enc: 'x', req: 'u1', from: 'v1' }, fakeBridge({ unlock: 'mac-unsupported' }), quiet);
  assert.deepEqual([unlock.ok, unlock.code], [false, 'mac-unsupported']);
  // Windows 上主进程回的是布尔值：结果和以前一样
  assert.equal((await run({ type: 'host-cmd', op: 'arrange', req: 't2', from: 'v1' }, fakeBridge({ tile: false }), quiet)).code, 'unavailable');
  assert.equal((await run({ type: 'host-cmd', op: 'lock', req: 'l1', from: 'v1' }, fakeBridge({ lock: false }), quiet)).code, 'failed');
  assert.equal((await run({ type: 'host-cmd', op: 'privacy', on: false, req: 'p2', from: 'v1' }, fakeBridge({ privacyOk: true }), quiet)).ok, true);
});

test('关机（协议文档 2.9，被控端 0.9.49 起）：没带 req 不执行；带了调主进程、写日志、回 ok', async () => {
  const b = fakeBridge();
  assert.equal(await run({ type: 'host-cmd', op: 'shutdown', from: 'v1' }, b, quiet), null);
  assert.deepEqual(b.calls, [], '没带 req 时不能关机');
  const logs = [];
  const r = await run({ type: 'host-cmd', op: 'shutdown', req: 's1', from: 'v1' }, b, (m) => logs.push(m));
  assert.deepEqual(r, { type: 'host-cmd-result', to: 'v1', req: 's1', op: 'shutdown', ok: true });
  assert.deepEqual(b.calls, [['shutdown']]);
  assert.ok(logs.some((m) => m.includes('控制端 v1 要求关机')), logs.join(' | '));
});

test('关机：系统没接受回 failed，Mac 上回 mac-unsupported', async () => {
  const failed = await run({ type: 'host-cmd', op: 'shutdown', req: 's2', from: 'v1' }, fakeBridge({ shutdown: false }), quiet);
  assert.deepEqual(failed, { type: 'host-cmd-result', to: 'v1', req: 's2', op: 'shutdown', ok: false, code: 'failed' });
  const mac = await run({ type: 'host-cmd', op: 'shutdown', req: 's3', from: 'v1' }, fakeBridge({ shutdown: 'mac-unsupported' }), quiet);
  assert.deepEqual([mac.ok, mac.code], [false, 'mac-unsupported']);
});

test('重启（协议文档 2.9）：没带 req 不执行；带了调主进程的 restart（不是 shutdown）、写日志、回 ok', async () => {
  const b = fakeBridge();
  assert.equal(await run({ type: 'host-cmd', op: 'restart', from: 'v1' }, b, quiet), null);
  assert.equal(await run({ type: 'host-cmd', op: 'restart', req: '', from: 'v1' }, b, quiet), null);
  assert.deepEqual(b.calls, [], '没带 req 时不能重启');
  const logs = [];
  const r = await run({ type: 'host-cmd', op: 'restart', req: 'r1', from: 'v1' }, b, (m) => logs.push(m));
  assert.deepEqual(r, { type: 'host-cmd-result', to: 'v1', req: 'r1', op: 'restart', ok: true });
  assert.deepEqual(b.calls, [['restart']]);
  assert.ok(logs.some((m) => m.includes('控制端 v1 要求重启')), logs.join(' | '));
});

test('重启：系统没接受回 failed，Mac 上回 mac-unsupported', async () => {
  const failed = await run({ type: 'host-cmd', op: 'restart', req: 'r2', from: 'v1' }, fakeBridge({ restart: false }), quiet);
  assert.deepEqual(failed, { type: 'host-cmd-result', to: 'v1', req: 'r2', op: 'restart', ok: false, code: 'failed' });
  const mac = await run({ type: 'host-cmd', op: 'restart', req: 'r3', from: 'v1' }, fakeBridge({ restart: 'mac-unsupported' }), quiet);
  assert.deepEqual([mac.ok, mac.code], [false, 'mac-unsupported']);
});

test('文件连接（不连画面下载，协议文档 4.10）：页面进程建连接，回下载上限；没成回错误码', async () => {
  const asked = [];
  const local = { fileLink: async (id, req) => (asked.push([id, req]), { get: 209715200 }) };
  assert.deepEqual(await run({ from: 'v1', op: 'file-link', req: 'k1' }, fakeBridge(), quiet, local), {
    type: 'host-cmd-result',
    to: 'v1',
    req: 'k1',
    op: 'file-link',
    ok: true,
    get: 209715200,
  });
  // 连同 req 交给页面进程：它发的 offer 要带上
  assert.deepEqual(asked, [['v1', 'k1']]);
  // 必须带 req：没带的不建连接、不回
  assert.equal(await run({ from: 'v1', op: 'file-link' }, fakeBridge(), quiet, local), null);
  assert.deepEqual(asked, [['v1', 'k1']]);
  // 电脑上关了下载、Mac 版、连接没建起来：页面进程回错误码
  for (const code of ['download-off', 'mac-unsupported', 'failed']) {
    const r = await run({ from: 'v1', op: 'file-link', req: 'k2' }, fakeBridge(), quiet, { fileLink: async () => code });
    assert.deepEqual([r.ok, r.code, r.get], [false, code, undefined]);
  }
  // 建连接时抛了错、页面没给这个接口（不该出现）：回 failed，不往外抛
  const logs = [];
  const thrown = await run({ from: 'v1', op: 'file-link', req: 'k3' }, fakeBridge(), (m) => logs.push(m), { fileLink: async () => { throw new Error('boom'); } });
  assert.deepEqual([thrown.ok, thrown.code], [false, 'failed']);
  assert.match(logs.join('\n'), /boom/);
  assert.equal((await run({ from: 'v1', op: 'file-link', req: 'k4' }, fakeBridge(), quiet)).code, 'failed');
  assert.equal((await run({ from: 'v1', op: 'file-link', req: 'k5' }, fakeBridge(), quiet, { fileLink: async () => null })).code, 'failed');
});

test('托管开关：交给主进程，错误码照原样回；参数不对回 bad-request，不带 req 什么都不做', async () => {
  const calls = [];
  let answer = true;
  const bridge = { setManaged: async (...args) => (calls.push(args), answer) };
  const cmd = (more) => run({ type: 'host-cmd', from: 'v1', op: 'managed', req: 'g1', session: 'local_a', on: true, ...more }, bridge, quiet);
  assert.deepEqual(await cmd(), { type: 'host-cmd-result', to: 'v1', req: 'g1', op: 'managed', ok: true });
  assert.equal((await cmd({ on: false })).ok, true);
  assert.deepEqual(calls, [['local_a', true], ['local_a', false]]);
  answer = 'not-found';
  assert.equal((await cmd()).code, 'not-found');
  calls.length = 0;
  assert.equal((await cmd({ on: 'yes' })).code, 'bad-request');
  assert.equal((await cmd({ session: 5 })).code, 'bad-request');
  assert.equal(await cmd({ req: undefined }), null);
  assert.deepEqual(calls, []);
});
