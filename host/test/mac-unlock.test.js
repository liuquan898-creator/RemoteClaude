'use strict';
// Mac 上从手机解锁（platform/darwin/unlock.js）：纯逻辑，系统调用都换成假的，哪个平台上都能跑
const test = require('node:test');
const assert = require('node:assert/strict');
const { createMacUnlock, createMacUnlockPipe, decodePassword, MAX_FAILURES, FAILURE_WINDOW_MS } = require('../platform/darwin/unlock');

/**
 * 假的 Mac：screen.locked、screen.onConsole 可以改；password 是正确的密码，敲进去的字攒在 typed 里，
 * 回车时对得上就解开。steps 记下按什么顺序做了什么
 */
function fakeMac({ password = 'Pa ss&中', locked = true, onConsole = true, inject = true } = {}) {
  const screen = { locked, onConsole, typed: '', steps: [], clock: 0, logs: [] };
  screen.opts = {
    isLocked: () => screen.locked,
    onConsole: () => screen.onConsole,
    wake: () => screen.steps.push('wake'),
    nudge: () => screen.steps.push('nudge'),
    typeChar: (ch) => {
      if (!inject) return false;
      screen.steps.push('char');
      screen.typed += ch;
      if (screen.onType) screen.onType(screen);
      return true;
    },
    pressEnter: () => {
      if (!inject) return false;
      screen.steps.push('enter');
      if (screen.typed === password) screen.locked = false;
      screen.typed = '';
      return true;
    },
    sleep: async (ms) => {
      if (screen.gate) await screen.gate;
      screen.clock += ms;
    },
    now: () => screen.clock,
    log: (msg) => screen.logs.push(msg),
  };
  return screen;
}

test('解锁：叫醒、露出密码框、逐字输入、回车，解开了回 null；非 ASCII 的字也照样输', async () => {
  const mac = fakeMac();
  const u = createMacUnlock(mac.opts);
  assert.equal(await u.unlock('Pa ss&中'), null);
  assert.equal(mac.locked, false);
  assert.deepEqual(mac.steps, ['wake', 'nudge', ...Array(7).fill('char'), 'enter']);
  assert.ok(!mac.logs.some((l) => l.includes('Pa ss')), '密码不写日志');
});

test('表情这类两个 UTF-16 码元的字一次敲完，不拆开', async () => {
  const mac = fakeMac({ password: 'a😀b' });
  const chars = [];
  mac.opts.typeChar = (ch) => (chars.push(ch), (mac.typed += ch), true);
  assert.equal(await createMacUnlock(mac.opts).unlock('a😀b'), null);
  assert.deepEqual(chars, ['a', '😀', 'b']);
});

test('密码不对：等一会儿还锁着回 still-locked；15 分钟里失败 3 次就先不试，过了 15 分钟又能试', async () => {
  const mac = fakeMac();
  const u = createMacUnlock(mac.opts);
  for (let i = 0; i < MAX_FAILURES; i++) assert.equal(await u.unlock('wrong'), 'still-locked');
  const steps = mac.steps.length;
  assert.equal(await u.unlock('Pa ss&中'), 'rate-limited');
  assert.equal(mac.steps.length, steps, '暂停期间什么都不输');
  mac.clock += FAILURE_WINDOW_MS;
  assert.equal(await u.unlock('Pa ss&中'), null);
});

test('解开以后失败次数清零', async () => {
  const mac = fakeMac();
  const u = createMacUnlock(mac.opts);
  assert.equal(await u.unlock('wrong'), 'still-locked');
  assert.equal(await u.unlock('wrong'), 'still-locked');
  assert.equal(await u.unlock('Pa ss&中'), null);
  mac.locked = true;
  for (let i = 0; i < MAX_FAILURES; i++) assert.equal(await u.unlock('wrong'), 'still-locked');
  assert.equal(await u.unlock('Pa ss&中'), 'rate-limited');
});

test('没锁屏：not-locked，什么都不做', async () => {
  const mac = fakeMac({ locked: false });
  assert.equal(await createMacUnlock(mac.opts).unlock('Pa ss&中'), 'not-locked');
  assert.deepEqual(mac.steps, []);
});

test('屏幕上是别人的登录界面（快速切换用户）：no-logon-screen，不输密码', async () => {
  const mac = fakeMac({ onConsole: false });
  assert.equal(await createMacUnlock(mac.opts).unlock('Pa ss&中'), 'no-logon-screen');
  assert.deepEqual(mac.steps, []);
});

test('输到一半电脑前有人解开了：马上停下，不把剩下的字敲进别的程序', async () => {
  const mac = fakeMac();
  mac.onType = (m) => {
    if (m.typed.length === 2) m.locked = false;
  };
  assert.equal(await createMacUnlock(mac.opts).unlock('Pa ss&中'), 'not-locked');
  assert.equal(mac.typed, 'Pa');
  assert.ok(!mac.steps.includes('enter'));
});

test('输到一半换成了别人的登录界面：停下回 no-logon-screen', async () => {
  const mac = fakeMac();
  mac.onType = (m) => {
    if (m.typed.length === 3) m.onConsole = false;
  };
  assert.equal(await createMacUnlock(mac.opts).unlock('Pa ss&中'), 'no-logon-screen');
  assert.equal(mac.typed, 'Pa ');
});

test('注入不了（没有辅助功能权限）：failed，不算一次密码错误', async () => {
  const mac = fakeMac({ inject: false });
  const u = createMacUnlock(mac.opts);
  for (let i = 0; i < MAX_FAILURES + 1; i++) assert.equal(await u.unlock('Pa ss&中'), 'failed');
  assert.ok(mac.logs.some((l) => l.includes('辅助功能')));
});

test('密码为空、太长、不是字符串：failed；上一次还没完：busy', async () => {
  const mac = fakeMac();
  const u = createMacUnlock(mac.opts);
  assert.equal(await u.unlock(''), 'failed');
  assert.equal(await u.unlock('x'.repeat(257)), 'failed');
  assert.equal(await u.unlock(null), 'failed');
  let release;
  mac.gate = new Promise((r) => (release = r));
  const first = u.unlock('Pa ss&中');
  assert.equal(await u.unlock('Pa ss&中'), 'busy');
  mac.gate = null;
  release();
  assert.equal(await first, null);
});

test('管道：STATUS 回锁没锁；UNLOCK 带 base64 的密码，回 OK 或 ERR 码；别的命令不支持', async () => {
  const mac = fakeMac();
  const pipe = createMacUnlockPipe(mac.opts);
  assert.deepEqual(await pipe.request('STATUS', 1500), { line: 'OK locked=1' });
  const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
  assert.deepEqual(await pipe.request('UNLOCK ' + b64('wrong'), 40000), { line: 'ERR still-locked' });
  assert.deepEqual(await pipe.request('UNLOCK ' + b64('Pa ss&中'), 40000), { line: 'OK' });
  assert.deepEqual(await pipe.request('STATUS', 1500), { line: 'OK locked=0' });
  assert.deepEqual(await pipe.request('UNLOCK ' + b64('Pa ss&中'), 40000), { line: 'ERR not-locked' });
  for (const line of ['ATTACH ' + b64('x'), 'SHADE ON', 'VDISPLAY ON', 'UNLOCK', '', null]) {
    assert.deepEqual(await pipe.request(line, 1000), { error: 'unsupported' }, String(line));
  }
  mac.locked = true;
  assert.deepEqual(await pipe.request('UNLOCK not*base64', 40000), { line: 'ERR failed' });
});

test('decodePassword：只认 base64', () => {
  assert.equal(decodePassword(Buffer.from('密码 1!', 'utf8').toString('base64')), '密码 1!');
  assert.equal(decodePassword('a b'), '');
  assert.equal(decodePassword(''), '');
  assert.equal(decodePassword(undefined), '');
});

test('和 lockstate.js 接起来：锁着时报可以解锁，解锁走的就是这里', async () => {
  const { createLockState } = require('../lockstate');
  const mac = fakeMac();
  const pipe = createMacUnlockPipe(mac.opts);
  const lock = createLockState({
    screenLocked: () => mac.locked,
    sessionInfo: () => null,
    ask: (line, ms) => pipe.request(line, ms),
    log: () => {},
  });
  await lock.poll();
  assert.equal(lock.current().locked, true);
  assert.equal(lock.current().unlock, true, '手机上显示解锁按钮');
  assert.equal(lock.shadeSupported(), false, 'Mac 没有隐私屏');
  assert.equal(await lock.unlock('wrong'), 'still-locked');
  assert.equal(await lock.unlock('Pa ss&中'), null);
  await lock.poll();
  assert.equal(lock.current().locked, false);
});
