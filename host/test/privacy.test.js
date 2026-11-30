'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { createPrivacy, unlockWithPrivacy, readSetting, writeSetting } = require('../privacy');

/** 假的解锁服务：记下收到的命令，replies[命令] 换成别的回应（null 表示连不上，Error 表示抛异常）；PING 回 shade=0/1 */
function fake(replies = {}, { initial = null, fallback = false, store } = {}) {
  const t = { sent: [], logs: [], changes: [], stored: [], shade: false, replies, timers: [] };
  t.p = createPrivacy({
    ask: async (line) => {
      t.sent.push(line);
      if (Object.prototype.hasOwnProperty.call(t.replies, line)) {
        const r = t.replies[line];
        if (r instanceof Error) throw r;
        return r === null ? { error: 'no-service' } : { line: r };
      }
      if (line === 'PING shade') return { line: `OK display=0 shade=${t.shade ? 1 : 0}` };
      t.shade = line === 'SHADE ON';
      return { line: 'OK' };
    },
    log: (m) => t.logs.push(m),
    initial,
    fallback,
    store: store || ((on) => t.stored.push(on)),
    onChange: (on) => t.changes.push(on),
    setTimer: (fn, ms) => {
      const timer = { fn, ms };
      t.timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => {
      t.timers = t.timers.filter((x) => x !== timer);
    },
  });
  t.tickPing = async () => {
    t.timers[0].fn();
    await new Promise((r) => setImmediate(r));
  };
  return t;
}

test('开关的初值来自记下的；没手动开关过就不写文件、不推变化', () => {
  assert.equal(fake({}, { initial: true }).p.wanted(), true);
  const t = fake();
  assert.equal(t.p.wanted(), false);
  assert.deepEqual(t.stored, []);
  assert.deepEqual(t.changes, []);
});

test('没锁时手动打开：发 SHADE ON，盖上了才记下开关、推给控制端；盖着期间每 2 秒报平安', async () => {
  const t = fake();
  assert.equal(await t.p.setWanted(true, false), true);
  assert.deepEqual(t.sent, ['SHADE ON']);
  assert.equal(t.p.isOn(), true);
  assert.equal(t.p.wanted(), true);
  assert.deepEqual(t.stored, [true]);
  assert.deepEqual(t.changes, [true]);
  assert.equal(t.timers.length, 1);
  assert.equal(t.timers[0].ms, 2000);
  await t.tickPing();
  assert.equal(t.sent.at(-1), 'PING shade');
  assert.equal(t.p.isOn(), true);
});

test('没锁时手动打开、黑幕没盖上：开关不变，不报平安，回 false', async () => {
  const t = fake({ 'SHADE ON': 'ERR failed' });
  assert.equal(await t.p.setWanted(true, false), false);
  assert.equal(t.p.wanted(), false);
  assert.equal(t.p.isOn(), false);
  assert.deepEqual(t.stored, []);
  assert.equal(t.timers.length, 0);
  assert.ok(t.logs.some((m) => m.includes('盖隐私屏没成功')), t.logs.join(' | '));
});

test('锁着时手动打开：只记下开关，不跟服务说话（解锁时再盖）', async () => {
  const t = fake();
  assert.equal(await t.p.setWanted(true, true), true);
  assert.deepEqual(t.sent, []);
  assert.equal(t.p.wanted(), true);
  assert.equal(t.p.isOn(), false);
  assert.deepEqual(t.stored, [true]);
  assert.deepEqual(t.changes, [true]);
});

test('手动关闭：先记下开关，黑幕盖着就只发 SHADE OFF（不锁屏），不再报平安', async () => {
  const t = fake({}, { initial: true });
  await t.p.cover('从手机解锁');
  assert.equal(await t.p.setWanted(false, false), true);
  assert.deepEqual(t.sent.filter((l) => l !== 'PING shade'), ['SHADE ON', 'SHADE OFF']);
  assert.equal(t.p.isOn(), false);
  assert.equal(t.p.wanted(), false);
  assert.deepEqual(t.stored, [false]);
  assert.deepEqual(t.changes, [false]);
  assert.equal(t.timers.length, 0);
});

test('黑幕没盖着时手动关闭：只记下开关，什么都不发', async () => {
  const t = fake({}, { initial: true });
  assert.equal(await t.p.setWanted(false, true), true);
  assert.deepEqual(t.sent, []);
  assert.equal(t.p.wanted(), false);
});

test('开关没变时不重复写、不重复推', async () => {
  const t = fake({}, { initial: true });
  await t.p.setWanted(true, false);
  await t.p.setWanted(true, true);
  assert.deepEqual(t.stored, []);
  assert.deepEqual(t.changes, []);
});

test('写开关的文件失败：记日志，这次运行里照样按新的', async () => {
  const t = fake({}, {
    store: () => {
      throw new Error('磁盘满了');
    },
  });
  assert.equal(await t.p.setWanted(true, true), true);
  assert.equal(t.p.wanted(), true);
  assert.deepEqual(t.changes, [true]);
  assert.ok(t.logs.some((m) => m.includes('磁盘满了')), t.logs.join(' | '));
});

test('被控端退出：发 SHADE END（先锁屏再撤），不再报平安；开关不变', async () => {
  const t = fake({}, { initial: true });
  await t.p.cover('从手机解锁');
  assert.equal(await t.p.end(), true);
  assert.equal(t.sent.at(-1), 'SHADE END');
  assert.equal(t.p.isOn(), false);
  assert.equal(t.timers.length, 0);
  assert.equal(t.p.wanted(), true);
  assert.deepEqual(t.changes, []);
  assert.ok(t.logs.at(-1).includes('锁了屏'), t.logs.join(' | '));
});

test('黑幕没盖着时退出：什么都不发', async () => {
  const t = fake({}, { initial: true });
  assert.equal(await t.p.end(), true);
  assert.deepEqual(t.sent, []);
});

test('已经盖着再盖：服务那边不重复盖（这里照发，服务已盖着时直接回 OK），只记一次日志', async () => {
  const t = fake();
  await t.p.cover('a');
  await t.p.cover('b');
  assert.equal(t.logs.filter((m) => m.includes('盖上了')).length, 1);
  assert.equal(t.timers.length, 1);
});

test('撤没成功：不再报平安，交给服务的看门狗锁屏、撤掉', async () => {
  const t = fake({ 'SHADE OFF': 'ERR busy' }, { initial: true });
  await t.p.cover('x');
  assert.equal(await t.p.setWanted(false, false), false);
  assert.equal(t.timers.length, 0, '不能靠 PING 让黑幕一直留着');
  assert.equal(t.p.isOn(), false);
  assert.equal(t.p.wanted(), false);
  assert.ok(t.logs.some((m) => m.includes('15 秒后会自己锁屏')), t.logs.join(' | '));
});

test('和服务说话时抛了异常：记下来，之后照常排队', async () => {
  const t = fake({ 'SHADE ON': new Error('管道坏了') });
  assert.equal(await t.p.cover('x'), false);
  assert.ok(t.logs.some((m) => m.includes('管道坏了')));
  delete t.replies['SHADE ON'];
  assert.equal(await t.p.cover('y'), true);
  assert.equal(t.p.isOn(), true);
});

test('电脑前有人按了 Ctrl+Alt+Del（服务那边锁了屏、撤了黑幕）：报平安时发现，记成黑幕没了，开关还是开', async () => {
  const t = fake({}, { initial: true });
  await t.p.cover('x');
  t.shade = false;
  await t.tickPing();
  assert.equal(t.p.isOn(), false);
  assert.equal(t.p.wanted(), true);
  assert.deepEqual(t.changes, []);
  assert.equal(t.timers.length, 0);
  assert.ok(t.logs.some((m) => m.includes('Ctrl+Alt+Del')), t.logs.join(' | '));
});

test('盖还没做完时被控端就要退出：结束排在后面，轮到时看到已经盖上，照样锁屏撤掉', async () => {
  const t = fake();
  const covering = t.p.cover('从手机解锁');
  const ending = t.p.end();
  assert.equal(await covering, true);
  assert.equal(await ending, true);
  assert.deepEqual(t.sent, ['SHADE ON', 'SHADE END']);
  assert.equal(t.p.isOn(), false);
});

test('正在撤的时候报平安回 shade=0：是自己撤的，不当成有人按了 Ctrl+Alt+Del', async () => {
  const logs = [];
  let finish;
  const offDone = new Promise((r) => (finish = r));
  let tick = null;
  const p = createPrivacy({
    ask: async (line) => {
      if (line === 'SHADE OFF') {
        await offDone;
        return { line: 'OK' };
      }
      if (line === 'PING shade') return { line: 'OK display=0 shade=0' };
      return { line: 'OK' };
    },
    log: (m) => logs.push(m),
    initial: true,
    setTimer: (fn) => ((tick = fn), {}),
    clearTimer: () => {},
  });
  await p.cover('x');
  const off = p.setWanted(false, false);
  tick();
  await new Promise((r) => setImmediate(r));
  assert.ok(!logs.some((m) => m.includes('Ctrl+Alt+Del')), logs.join(' | '));
  finish();
  await off;
  assert.equal(p.isOn(), false);
});

test('读写开关的文件：没有文件是 null（没记过）；写了再读是写的值；内容不对当没记过并记日志', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-privacy-'));
  const file = path.join(dir, 'sub', 'privacy.json');
  const logs = [];
  const log = (m) => logs.push(m);
  try {
    assert.equal(readSetting(file, { log }), null);
    assert.deepEqual(logs, [], '文件不在是正常情况，不记日志');
    writeSetting(file, false);
    assert.equal(readSetting(file, { log }), false);
    writeSetting(file, true);
    assert.equal(readSetting(file, { log }), true);
    fs.writeFileSync(file, '{"on":"yes"}');
    assert.equal(readSetting(file, { log }), null);
    fs.writeFileSync(file, 'not json');
    assert.equal(readSetting(file, { log }), null);
    assert.equal(logs.length, 2, logs.join(' | '));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('读开关的文件出了"不存在"以外的错：当没记过，记日志', () => {
  const logs = [];
  const err = Object.assign(new Error('拒绝访问'), { code: 'EACCES' });
  const v = readSetting('x', {
    readFileSync: () => {
      throw err;
    },
    log: (m) => logs.push(m),
  });
  assert.equal(v, null);
  assert.ok(logs[0].includes('拒绝访问'), logs.join(' | '));
});

test('没记过开关：按默认值；头一次手动开关时写下来，哪怕和默认一样（之后就不再按默认）', async () => {
  const t = fake({}, { fallback: true });
  assert.equal(t.p.wanted(), true);
  assert.equal(await t.p.setWanted(true, true), true);
  assert.deepEqual(t.stored, [true]);
  assert.deepEqual(t.changes, [], '开关没变，不用推');
});

test('旧版 App 带着"解锁时打开隐私屏"来解锁：没记过开关时拿它当初值记下；记过以后不改开关', () => {
  let t = fake({}, { fallback: true });
  assert.equal(t.p.forUnlock(false), false);
  assert.equal(t.p.wanted(), false);
  assert.deepEqual(t.stored, [false]);
  assert.deepEqual(t.changes, [false]);
  assert.equal(t.p.forUnlock(true), false, '记过以后按开关（关）');
  assert.deepEqual(t.stored, [false]);

  t = fake({}, { fallback: false });
  assert.equal(t.p.forUnlock(true), true);
  assert.equal(t.p.wanted(), true);
  assert.deepEqual(t.stored, [true]);
});

test('旧版 App 设置里关着（privacy:false）：这次不盖，开关不变（黑幕盖不上时旧 App 能这样脱困）；新 App 不带就按开关', () => {
  const t = fake({}, { initial: true });
  assert.equal(t.p.forUnlock(false), false);
  assert.equal(t.p.wanted(), true);
  assert.deepEqual(t.stored, []);
  assert.equal(t.p.forUnlock(undefined), true);
  assert.equal(t.p.forUnlock(true), true);
  const off = fake({}, { initial: false });
  assert.equal(off.p.forUnlock(true), false, '旧 App 要盖、开关关着：按开关');
  assert.equal(off.p.forUnlock(undefined), false);
});

/** unlockWithPrivacy 用的假隐私屏和假解锁 */
function unlockFake({ covers = true, code = null } = {}) {
  const t = { calls: [] };
  t.shade = { cover: async (reason) => (t.calls.push(['cover', reason]), covers) };
  t.unlock = async () => (t.calls.push(['unlock']), code);
  return t;
}

test('解锁：开关开着就先盖再解；关着（或者旧版服务不认 SHADE，调用方传 false）不盖', async () => {
  let t = unlockFake();
  assert.equal(await unlockWithPrivacy({ want: true, detached: false, ...t }), null);
  assert.deepEqual(t.calls, [['cover', '从手机解锁'], ['unlock']]);
  t = unlockFake();
  assert.equal(await unlockWithPrivacy({ want: false, detached: false, ...t }), null);
  assert.deepEqual(t.calls, [['unlock']]);
});

test('解锁：要盖却没盖上，不解锁，回 privacy-failed', async () => {
  const t = unlockFake({ covers: false });
  assert.equal(await unlockWithPrivacy({ want: true, detached: false, ...t }), 'privacy-failed');
  assert.deepEqual(t.calls, [['cover', '从手机解锁']]);
});

test('解锁：远程桌面断开、要先接回的，解开以后才盖；没解开不盖', async () => {
  let t = unlockFake();
  await unlockWithPrivacy({ want: true, detached: true, ...t });
  assert.deepEqual(t.calls, [['unlock'], ['cover', '从手机接回、解锁']]);
  t = unlockFake({ code: 'still-locked' });
  assert.equal(await unlockWithPrivacy({ want: true, detached: true, ...t }), 'still-locked');
  assert.deepEqual(t.calls, [['unlock']]);
});
