'use strict';
/**
 * "建议的任务"卡片（Claude 提议新开一个会话，docs/09 第 4.1 节）：手机上允许过的直接替用户按"开始会话"，
 * 其它的提醒到手机，选了再按；有没有启动看桌面端的会话记录。时钟、记录、按按钮都是假的。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  createSideCards, startsOnAllow, GRACE_MS, ALLOW_MS, MISSING_MS, RETRY_MS, CONFIRM_MS,
  START_LABEL, HERE_LABEL, DISMISS_LABEL, LATER_LABEL,
} = require('../sidecards');

const T0 = new Date(2026, 11, 22, 7, 1, 1).getTime();
const SESS = 'local_b0de6a46-7844-40a7-8567-b8e87dd0471c';
const CLI = '810a9a64-6898-4fa7-b61d-8a044f38292d';
const TASK = 'task_8152c3db';
const settle = () => new Promise((r) => setImmediate(r));

function setup(over = {}) {
  const env = {
    now: T0,
    logs: [],
    notices: new Map(),
    presses: [],
    records: { [TASK]: { state: 'open', title: '修登录超时', tldr: '登录 30 秒没反应时给提示', cli: CLI, sessionTitle: 'AI 游戏团建', same: 1 } },
    pressResult: { ok: true },
  };
  env.cards = createSideCards({
    log: (m) => env.logs.push(m),
    read: (session, id) => (session === SESS ? env.records[id] || null : null),
    press: async (req) => {
      env.presses.push(req);
      return typeof env.pressResult === 'function' ? env.pressResult(req) : env.pressResult;
    },
    notify: (key, n) => env.notices.set(key, n),
    clearNotice: (key) => env.notices.delete(key),
    now: () => env.now,
    ...over,
  });
  env.advance = async (ms) => {
    for (let left = ms; left > 0; left -= 1000) {
      env.now += Math.min(1000, left);
      env.cards.tick();
      await settle();
    }
  };
  env.propose = (id = TASK) => env.cards.proposed({ id, session: SESS, at: env.now });
  /** 手机上在提醒里选了一项：审批模块先收起提醒，再告诉发提醒的一方 */
  env.pick = async (label) => {
    const [key, n] = [...env.notices][0];
    env.notices.delete(key);
    n.onAnswer(label);
    await settle();
  };
  return env;
}

test('手机上允许过的提案：卡片一出来就替用户按"开始会话"，不再另外提醒；记录里启动了就完事', async () => {
  const t = setup();
  t.cards.allowed({ cli: CLI, title: '修登录超时' });
  t.now += 1000;
  t.propose();
  await t.advance(1000);
  assert.deepEqual(t.presses, [{ session: SESS, choice: 'start', title: '修登录超时' }]);
  assert.equal(t.notices.size, 0);
  t.records[TASK].state = 'started';
  await t.advance(1000);
  assert.equal(t.cards.open.length, 0);
  assert.equal(t.notices.size, 0);
  assert.ok(t.logs.some((m) => m.includes('启动了')), t.logs.join(' / '));
});

test('没经过手机允许的卡片：几秒后提醒手机，带标题和说明，四个选项；在电脑上点了就收回', async () => {
  const t = setup();
  t.propose();
  await t.advance(GRACE_MS - 1000);
  assert.equal(t.notices.size, 0, '先等几秒，人就在电脑前的话已经点了');
  await t.advance(2000);
  assert.equal(t.notices.size, 1);
  const n = [...t.notices.values()][0];
  assert.equal(n.title, 'AI 游戏团建');
  assert.match(n.text, /修登录超时/);
  assert.match(n.text, /登录 30 秒没反应时给提示/);
  assert.deepEqual(n.options.map((o) => o.label), [START_LABEL, HERE_LABEL, DISMISS_LABEL, LATER_LABEL]);
  assert.equal(t.presses.length, 0, '没人选就不按');
  t.records[TASK].state = 'dismissed';
  await t.advance(1000);
  assert.equal(t.notices.size, 0);
  assert.equal(t.cards.open.length, 0);
});

test('在提醒里选：三个选项各按各的按钮；"先放着"不按、也不再提醒', async () => {
  for (const [label, choice] of [[START_LABEL, 'start'], [HERE_LABEL, 'here'], [DISMISS_LABEL, 'dismiss']]) {
    const t = setup();
    t.propose();
    await t.advance(GRACE_MS + 1000);
    await t.pick(label);
    assert.deepEqual(t.presses, [{ session: SESS, choice, title: '修登录超时' }]);
  }
  const t = setup();
  t.propose();
  await t.advance(GRACE_MS + 1000);
  await t.pick(LATER_LABEL);
  await t.advance(60000);
  assert.equal(t.presses.length, 0);
  assert.equal(t.notices.size, 0);
});

test('没按成：再提醒一次，开头说明原因，可以再选', async () => {
  const t = setup();
  t.pressResult = { ok: false, code: 'locked' };
  t.cards.allowed({ cli: CLI, title: '修登录超时' });
  t.propose();
  await t.advance(2000);
  assert.equal(t.notices.size, 1);
  assert.match([...t.notices.values()][0].text, /^刚才替你按"开始会话"没按成：电脑锁着屏/);
  t.pressResult = { ok: true };
  await t.pick(START_LABEL);
  assert.equal(t.presses.length, 2);
  t.records[TASK].state = 'started';
  await t.advance(1000);
  assert.equal(t.cards.open.length, 0);
});

for (const over of ['ui-missing', 'busy']) test(`按了没反应就再按一次；第二次没按成（${over}，第一次多半已经按成、正在启动）不算失败，一直没结果才提醒`, async () => {
  const t = setup();
  t.cards.allowed({ cli: CLI, title: '修登录超时' });
  t.propose();
  await t.advance(1000);
  t.pressResult = { ok: false, code: over };
  await t.advance(RETRY_MS + 1000);
  assert.equal(t.presses.length, 2);
  assert.equal(t.notices.size, 0);
  await t.advance(20000);
  assert.equal(t.presses.length, 2, '最多按两次');
  assert.equal(t.notices.size, 0, '建工作树要一会儿，先等着');
  await t.advance(CONFIRM_MS);
  assert.equal(t.notices.size, 1);
  assert.match([...t.notices.values()][0].text, /没有反应/);
});

test('允许只管这一张：标题对不上、别的会话、隔太久的都不自动按，只提醒；用过一次就没了', async () => {
  for (const a of [{ cli: CLI, title: '别的任务' }, { cli: 'other', title: '修登录超时' }]) {
    const t = setup();
    t.cards.allowed(a);
    t.propose();
    await t.advance(GRACE_MS + 1000);
    assert.equal(t.presses.length, 0);
    assert.equal(t.notices.size, 1);
  }
  let t = setup();
  t.cards.allowed({ cli: CLI, title: '修登录超时' });
  t.now += ALLOW_MS + 1000;
  t.propose();
  await t.advance(GRACE_MS + 1000);
  assert.equal(t.presses.length, 0);

  // 允许之前就在的同名卡片不算：允许的是后来那次提议
  t = setup();
  t.propose();
  await t.advance(2000);
  t.cards.allowed({ cli: CLI, title: '修登录超时' });
  await t.advance(1000);
  assert.equal(t.presses.length, 0);

  // 用过一次就没了
  t = setup();
  t.cards.allowed({ cli: CLI, title: '修登录超时' });
  t.propose();
  await t.advance(1000);
  t.records[TASK].state = 'started';
  await t.advance(1000);
  t.records.task_2 = { ...t.records[TASK], state: 'open' };
  t.propose('task_2');
  await t.advance(2000);
  assert.equal(t.presses.length, 1);
});

test('会话里有两张同名的卡片：界面上分不清，允许过的也不按，提醒去电脑上点，不给选项', async () => {
  const t = setup();
  t.records[TASK].same = 2;
  t.cards.allowed({ cli: CLI, title: '修登录超时' });
  t.propose();
  await t.advance(2000);
  assert.equal(t.presses.length, 0);
  assert.equal(t.notices.size, 1);
  const n = [...t.notices.values()][0];
  assert.match(n.text, /同名/);
  assert.match(n.text, /电脑上点/);
  assert.equal(n.options, undefined);
});

test('提醒发出去以后才冒出同名的卡片：选了也不按，改成提醒去电脑上点', async () => {
  const t = setup();
  t.propose();
  await t.advance(GRACE_MS + 1000);
  t.records[TASK].same = 2;
  await t.advance(1000);
  await t.pick(START_LABEL);
  await t.advance(1000);
  assert.equal(t.presses.length, 0);
  assert.equal([...t.notices.values()][0].options, undefined);
});

test('按了一次还没结果，这时冒出同名的卡片：不再按第二次（免得按到没同意过的那张）', async () => {
  const t = setup();
  t.cards.allowed({ cli: CLI, title: '修登录超时' });
  t.propose();
  await t.advance(1000);
  t.records[TASK].same = 2;
  await t.advance(RETRY_MS + 5000);
  assert.equal(t.presses.length, 1);
  t.records[TASK].state = 'started';
  await t.advance(1000);
  assert.equal(t.cards.open.length, 0);
  assert.equal(t.notices.size, 0);
});

test('会话记录偶尔读不到（正在写）：不丢掉卡片，提醒也不收回', async () => {
  const t = setup();
  t.propose();
  await t.advance(MISSING_MS + 5000);
  const rec = t.records[TASK];
  t.records = {};
  await t.advance(2000);
  assert.equal(t.cards.open.length, 1);
  assert.equal(t.notices.size, 1);
  t.records = { [TASK]: rec };
  await t.advance(MISSING_MS);
  assert.equal(t.cards.open.length, 1);

  // 被控端刚启动、往回读日志读到的旧卡片，第一次就没读到记录
  const old = setup();
  const saved = old.records;
  old.records = {};
  old.cards.proposed({ id: TASK, session: SESS, at: old.now - 3600000 });
  await old.advance(2000);
  old.records = saved;
  await old.advance(1000);
  assert.equal(old.notices.size, 1);
});

test('记录里一直没有这张卡片（会话删了、日志里的旧卡片）：不提醒，不盯了', async () => {
  const t = setup();
  t.records = {};
  t.propose();
  await t.advance(MISSING_MS + 2000);
  assert.equal(t.notices.size, 0);
  assert.equal(t.cards.open.length, 0);
});

test('按的时候出错、会话窗口开不出来：都说人话', async () => {
  for (const [r, re] of [
    [{ ok: false, code: 'ui-missing', step: 'card' }, /没在这个会话的窗口里找到这张卡片/],
    [{ ok: false, code: 'ui-missing', step: 'card-button' }, /卡片上没有这个按钮/],
    [{ ok: false, code: 'ui-missing', step: 'card-twins' }, /同名/],
    [{ ok: false, code: 'no-window' }, /没能把这个会话的窗口开出来/],
    [{ ok: false, code: 'busy' }, /正在打开别的会话/],
    [() => { throw new Error('boom'); }, /被控端出错/],
  ]) {
    const t = setup();
    t.pressResult = r;
    t.propose();
    await t.advance(GRACE_MS + 1000);
    await t.pick(START_LABEL);
    await t.advance(1000);
    assert.match([...t.notices.values()][0].text, re);
  }
});

test('哪些审批允许以后会替用户直接启动：只有 Claude 自己提议的那种', () => {
  const req = (tool, initiation) => ({ tool, params: [{ key: 'title', value: '修登录超时' }, ...(initiation ? [{ key: 'initiation', value: initiation }] : [])] });
  assert.equal(startsOnAllow(req('mcp__ccd_session__start_session', 'own_initiative')), true);
  assert.equal(startsOnAllow(req('mcp__ccd_session__start_session', 'user_asked')), false, '允许了桌面端自己就启动，没有卡片');
  assert.equal(startsOnAllow(req('mcp__ccd_session__start_session')), false);
  assert.equal(startsOnAllow(req('Bash', 'own_initiative')), false);
});

test('会话托管时没人答就自动按"开始会话"：提醒里写明是哪个会话、选哪一项；同名的、按过没按成的、被控端启动前就有的不带', async () => {
  let t = setup();
  t.propose();
  await t.advance(GRACE_MS + 1000);
  assert.deepEqual([...t.notices.values()][0].auto, { sessionId: CLI, label: START_LABEL });
  t.pressResult = { ok: false, code: 'locked' };
  await t.pick(START_LABEL);
  await t.advance(1000);
  assert.equal(t.notices.size, 1);
  assert.equal([...t.notices.values()][0].auto, undefined, '刚才没按成，等用户来看');

  t = setup();
  t.records[TASK].same = 2;
  t.propose();
  await t.advance(GRACE_MS + 1000);
  assert.equal([...t.notices.values()][0].auto, undefined);

  t = setup();
  t.cards.proposed({ id: TASK, session: SESS, at: t.now - 3600000, backlog: true });
  await t.advance(1000);
  assert.equal(t.notices.size, 1, '照常提醒');
  assert.equal([...t.notices.values()][0].auto, undefined, '可能在重启前选过"先放着"');
});
