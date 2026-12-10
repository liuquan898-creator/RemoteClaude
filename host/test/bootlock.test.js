'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { decide, readState, writeState, reasonText, run, MAX_SINCE_LOGON_MS, SAME_LOGON_MS, STATE_FILE } = require('../bootlock');

const LOGON = Date.UTC(2026, 11, 10, 4, 48, 15);

/** 全都满足、该锁的一组条件，各条用例只改其中一项 */
function ok(over = {}) {
  return {
    platform: 'win32',
    enabled: true,
    packaged: true,
    env: {},
    autoLogon: '1',
    logonTime: LOGON,
    now: LOGON + 20000,
    locked: false,
    lastLockedLogon: null,
    ...over,
  };
}

test('decide：全都满足时锁，带上离登录多久', () => {
  assert.deepEqual(decide(ok()), { lock: true, sinceLogonMs: 20000 });
  // 正好 180 秒还锁
  assert.equal(decide(ok({ now: LOGON + MAX_SINCE_LOGON_MS })).lock, true);
});

test('decide：不是 Windows 不锁', () => {
  assert.deepEqual(decide(ok({ platform: 'darwin' })), { lock: false, reason: 'platform' });
});

test('decide：配置里没打开 lockOnBoot 不锁', () => {
  assert.deepEqual(decide(ok({ enabled: false })), { lock: false, reason: 'off' });
});

test('decide：开发版、另起的测试被控端不锁，除非设了 RC_BOOT_LOCK=1', () => {
  assert.equal(decide(ok({ packaged: false })).reason, 'dev');
  assert.equal(decide(ok({ env: { RC_HOST_PROFILE: 'C:\\tmp\\p' } })).reason, 'dev');
  assert.equal(decide(ok({ packaged: false, env: { RC_BOOT_LOCK: '0' } })).reason, 'dev');
  assert.equal(decide(ok({ packaged: false, env: { RC_BOOT_LOCK: '1' } })).lock, true);
  assert.equal(decide(ok({ env: { RC_HOST_PROFILE: 'C:\\tmp\\p', RC_BOOT_LOCK: '1' } })).lock, true);
});

test('decide：Windows 没开自动登录不锁（AutoAdminLogon 不是 "1"、没有这个值）', () => {
  for (const v of ['0', '', null, 1, ' 1']) {
    assert.deepEqual(decide(ok({ autoLogon: v })), { lock: false, reason: 'no-autologon', autoLogon: v }, String(v));
  }
});

test('decide：取不到登录时刻不锁', () => {
  assert.equal(decide(ok({ logonTime: null })).reason, 'no-logon-time');
  assert.equal(decide(ok({ logonTime: NaN })).reason, 'no-logon-time');
});

test('decide：离登录超过 180 秒不锁', () => {
  assert.deepEqual(decide(ok({ now: LOGON + MAX_SINCE_LOGON_MS + 1 })), {
    lock: false,
    reason: 'too-late',
    sinceLogonMs: MAX_SINCE_LOGON_MS + 1,
  });
  assert.equal(MAX_SINCE_LOGON_MS, 180000);
});

test('decide：已经锁着不锁', () => {
  assert.equal(decide(ok({ locked: true })).reason, 'already-locked');
});

test('decide：这次登录已经锁过不再锁', () => {
  assert.equal(decide(ok({ lastLockedLogon: LOGON })).reason, 'already-done');
});

test('decide：登录时刻相差 5 秒以内算同一次登录，再多就是另一次', () => {
  assert.equal(SAME_LOGON_MS, 5000);
  assert.equal(decide(ok({ lastLockedLogon: LOGON - 5000 })).reason, 'already-done');
  assert.equal(decide(ok({ lastLockedLogon: LOGON + 5000 })).reason, 'already-done');
  assert.equal(decide(ok({ lastLockedLogon: LOGON - 5001 })).lock, true);
  assert.equal(decide(ok({ lastLockedLogon: LOGON + 5001 })).lock, true);
});

test('readState / writeState：写了读得回来；文件不存在、内容坏了都当没锁过', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-bootlock-'));
  try {
    assert.equal(readState(dir), null);
    assert.equal(writeState(path.join(dir, 'sub'), LOGON, { now: LOGON + 3000 }), true);
    assert.equal(readState(path.join(dir, 'sub')), LOGON);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'sub', STATE_FILE), 'utf8'));
    assert.equal(saved.logonAt, new Date(LOGON).toISOString());
    assert.equal(saved.lockedAt, new Date(LOGON + 3000).toISOString());

    for (const bad of ['', '{', 'null', '[]', '{"logonTime":"x"}', '{"other":1}']) {
      fs.writeFileSync(path.join(dir, STATE_FILE), bad);
      assert.equal(readState(dir), null, bad);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const logs = [];
  const okWrite = writeState('X:\\nowhere', LOGON, {
    mkdir: () => {},
    writeFile: () => {
      throw new Error('拒绝访问');
    },
    log: (m) => logs.push(m),
  });
  assert.equal(okWrite, false);
  assert.match(logs[0], /拒绝访问/);
});

/** 假的 win32：lockWorkStation 只记次数，lockedAfter 次之后 isLocked 才回 true */
function fakeWin32({ autoLogon = '1', logonTime = LOGON, lockedAfter = 1, lockedAtStart = false } = {}) {
  const w = {
    locks: 0,
    autoAdminLogon: () => autoLogon,
    sessionLogonTime: () => logonTime,
    isLocked: () => lockedAtStart || (lockedAfter > 0 && w.locks >= lockedAfter),
    lockWorkStation: () => {
      w.locks++;
      return true;
    },
  };
  return w;
}

function runWith(win32, over = {}) {
  const logs = [];
  const written = [];
  const p = run({
    platform: 'win32',
    enabled: true,
    packaged: true,
    env: {},
    dir: 'D',
    win32,
    now: () => LOGON + 30000,
    sleep: async () => {},
    log: (m) => logs.push(m),
    state: { readState: () => null, writeState: (dir, t) => written.push(t) },
    ...over,
  });
  return { p, logs, written };
}

test('run：锁屏、记下登录时刻、核对锁上了', async () => {
  const w = fakeWin32();
  const { p, logs, written } = runWith(w);
  // 锁屏在第一个 await 之前就调了
  assert.equal(w.locks, 1);
  const r = await p;
  assert.equal(r.locked, true);
  assert.deepEqual(written, [LOGON]);
  assert.deepEqual(logs, ['登录后 30 秒，锁屏', '已锁上']);
});

test('run：第一次没锁上再锁一次', async () => {
  const w = fakeWin32({ lockedAfter: 2 });
  const { p, logs } = runWith(w);
  assert.equal((await p).locked, true);
  assert.equal(w.locks, 2);
  assert.deepEqual(logs, ['登录后 30 秒，锁屏', '没锁上，再锁一次', '已锁上']);

  const w2 = fakeWin32({ lockedAfter: 0 });
  const r2 = runWith(w2);
  assert.equal((await r2.p).locked, false);
  assert.equal(w2.locks, 2);
  assert.equal(r2.logs.at(-1), '还是没锁上');
});

test('run：lockOnBoot 关着、不是 Windows 时什么都不读、不打日志', async () => {
  const touched = [];
  const spy = new Proxy({}, { get: (_, k) => () => touched.push(k) });
  for (const over of [{ enabled: false }, { platform: 'darwin' }]) {
    const { p, logs, written } = runWith(spy, { ...over, state: { readState: () => touched.push('read'), writeState: () => touched.push('write') } });
    assert.equal((await p).lock, false);
    assert.deepEqual(logs, []);
    assert.deepEqual(written, []);
  }
  assert.deepEqual(touched, []);
});

test('run：不锁时日志写明原因，不锁屏、不记状态', async () => {
  const cases = [
    [{ win32: fakeWin32({ autoLogon: '0' }) }, /Windows 没开自动登录（AutoAdminLogon 是 "0"）/],
    [{ win32: fakeWin32({ autoLogon: null }) }, /AutoAdminLogon 是 读不出来/],
    [{ win32: fakeWin32({ logonTime: null }) }, /登录时刻取不到/],
    [{ win32: fakeWin32(), now: () => LOGON + 600000 }, /离登录已经 600 秒（超过 180 秒）/],
    [{ win32: fakeWin32({ lockedAtStart: true }) }, /已经锁着/],
    [{ win32: fakeWin32(), state: { readState: () => LOGON + 2000, writeState: () => assert.fail('不该写') } }, /这次登录已经锁过/],
    [{ win32: fakeWin32(), packaged: false }, /RC_BOOT_LOCK=1/],
  ];
  for (const [over, re] of cases) {
    const { p, logs, written } = runWith(over.win32 || fakeWin32(), over);
    const r = await p;
    assert.equal(r.lock, false);
    assert.equal(logs.length, 1);
    assert.match(logs[0], re);
    assert.deepEqual(written, []);
    assert.equal((over.win32 || { locks: 0 }).locks, 0);
  }
});

test('run：win32 调用出错当成取不到，不锁', async () => {
  const w = fakeWin32();
  w.sessionLogonTime = () => {
    throw new Error('坏了');
  };
  const { p, logs } = runWith(w);
  assert.equal((await p).reason, 'no-logon-time');
  assert.equal(w.locks, 0);
  assert.match(logs[0], /登录时刻取不到/);
});

test('reasonText：开关关着、不是 Windows 没有日志文字', () => {
  assert.equal(reasonText({ reason: 'off' }), '');
  assert.equal(reasonText({ reason: 'platform' }), '');
});
