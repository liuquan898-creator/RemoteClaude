'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createManaged, decide, AUTO_MS, START_TOOL, PICKED_NOTE, JUDGE_ANSWER } = require('../managed');
const { createApprovals, toItem } = require('../approvals');

const quiet = () => {};
function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-managed-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const q = (question, labels, multiSelect = false) => ({ question, header: '', multiSelect, options: labels.map((label) => ({ label, description: '' })) });
const askReq = (questions, more = {}) => ({ id: 'aaaaaaaaaaaaaaaa', kind: 'ask', tool: 'AskUserQuestion', sessionId: 'cli-1', cwd: '', questions, createdAt: Date.now(), ...more });

// ---------------------------------------------------------------- 怎么答

test('标了推荐的选第一个推荐项，答案后面写明用户没看过；几种括号、英文写法都认', () => {
  for (const label of ['甲（推荐）', '甲 (推荐)', 'A (Recommended)', '【推荐】甲']) {
    const d = decide(toItem(askReq([q('选哪个？', ['别的', label, '乙（推荐）'])])));
    assert.deepEqual(d.answer, { choice: 'allow', answers: { '选哪个？': label + PICKED_NOTE } });
    assert.equal(d.text, `自动选「${label}」`);
  }
});

test('没标推荐的不替用户选，让 Claude 自己判断；"不推荐""按推荐只改客户端"不算推荐标记', () => {
  for (const labels of [['做过了', '还没做'], ['甲（不推荐）', '乙'], ['按推荐只改客户端', '先不改']]) {
    const d = decide(toItem(askReq([q('情况？', labels)])));
    assert.deepEqual(d.answer.answers, { '情况？': JUDGE_ANSWER });
    assert.equal(d.text, '让 Claude 自己判断');
  }
});

test('几个问题一起问：各按各的，多选给数组', () => {
  const d = decide(toItem(askReq([q('单选？', ['A（推荐）', 'B']), q('多选？', ['甲（推荐）', '乙（推荐）'], true), q('没标？', ['x', 'y'], true)])));
  assert.deepEqual(d.answer.answers, { '单选？': 'A（推荐）' + PICKED_NOTE, '多选？': ['甲（推荐）' + PICKED_NOTE], '没标？': [JUDGE_ANSWER] });
  assert.equal(d.text, '自动选推荐项，没标推荐的让 Claude 自己判断');
  assert.equal(decide(toItem(askReq([q('一？', ['A（推荐）']), q('二？', ['B（推荐）'])]))).text, '每个问题都自动选推荐项');
});

test('审批只放行启动子会话；跑命令、控制电脑、计划审批、子代理发起的都等用户', () => {
  const perm = (tool, more = {}) => toItem({ id: 'bbbbbbbbbbbbbbbb', kind: 'permission', tool, ...more });
  assert.deepEqual(decide(perm(START_TOOL)).answer, { choice: 'allow' });
  for (const tool of ['Bash', 'PowerShell', '计划', 'ExitPlanMode', 'mcp__computer-use__request_access', 'mcp__ccd_session__start_session2', '']) {
    assert.equal(decide(perm(tool)), null, tool);
  }
  assert.equal(decide(perm(START_TOOL, { agent: 'Explore' })), null);
  assert.equal(decide(toItem(askReq([q('？', ['A（推荐）'])], { tool: '会话提醒' }))), null, '不是 AskUserQuestion 的提问');
  assert.equal(decide(toItem(askReq([]))), null);
});

// ---------------------------------------------------------------- 开关

test('开关：子会话跟着父会话，记在文件里重启还在；计时从开的那一刻算', (t) => {
  const file = path.join(tempDir(t), 'sub', 'managed.json');
  const lineages = { root: ['local_a'], child: ['local_b', 'local_a'], grand: ['local_c', 'local_b', 'local_a'], other: ['local_x'] };
  const make = (now) => createManaged({ file, log: quiet, lineageForCli: (cli) => lineages[cli] || [], now: () => now });
  const m = make(1000);
  assert.equal(m.sinceForCli('child'), 0);
  assert.equal(m.set(['local_a'], true), true);
  for (const cli of ['root', 'child', 'grand']) assert.equal(m.sinceForCli(cli), 1000, cli);
  assert.equal(m.sinceForCli('other'), 0);
  assert.equal(m.sinceForCli('没有这个会话'), 0);
  assert.equal(m.ownerOf(lineages.root), 'local_a');
  assert.equal(m.ownerOf(lineages.grand), 'local_a');
  assert.equal(m.ownerOf(lineages.other), '');
  assert.equal(make(5000).sinceForCli('grand'), 1000, '重启后还是原来的时间');
});

/** 编号 -> lineage：b、c 是 a 的子会话，d 是 b 的子会话，x 不相干 */
const FAMILY = { a: ['local_a'], b: ['local_b', 'local_a'], c: ['local_c', 'local_a'], d: ['local_d', 'local_b', 'local_a'], x: ['local_x'] };
const family = (t, now = Date.now, file = path.join(tempDir(t), 'managed.json')) =>
  createManaged({ file, log: quiet, now, lineageForCli: (cli) => FAMILY[cli] || [], lineageOf: (id) => FAMILY[id.slice('local_'.length)] || [] });

test('开关：已经托管的再开一次不重新计时；子会话先单独开过的，父会话再开也不推迟它', (t) => {
  let now = 1000;
  const m = family(t, () => now);
  m.set(FAMILY.b, true); // 先单独开子会话
  assert.equal(m.sinceForCli('a'), 0, '只开子会话，父会话和旁边的不跟着');
  assert.equal(m.sinceForCli('c'), 0);
  now = 2000;
  m.set(FAMILY.a, true);
  m.set(FAMILY.b, true);
  m.set(FAMILY.c, true);
  assert.deepEqual(['a', 'b', 'c', 'd'].map((cli) => m.sinceForCli(cli)), [2000, 1000, 2000, 1000]);
  assert.equal(m.ownerOf(FAMILY.b), 'local_b');
  assert.equal(m.ownerOf(FAMILY.c), 'local_a');
});

test('开关：关子会话只关它和它自己的子会话，父会话和旁边的照样托管；重启也在；再开从那一刻算', (t) => {
  let now = 1000;
  const file = path.join(tempDir(t), 'managed.json');
  const m = family(t, () => now, file);
  const all = (x = m) => ['a', 'b', 'c', 'd'].map((cli) => x.sinceForCli(cli));
  m.set(FAMILY.a, true);
  m.set(FAMILY.b, false);
  assert.deepEqual(all(), [1000, 0, 1000, 0]);
  assert.equal(m.ownerOf(FAMILY.b), '');
  assert.equal(m.ownerOf(FAMILY.d), '');
  assert.deepEqual(all(family(t, () => now, file)), [1000, 0, 1000, 0], '重启后还是关着的');
  now = 5000;
  m.set(FAMILY.b, true);
  assert.deepEqual(all(), [1000, 5000, 1000, 5000]);
  m.set(FAMILY.b, false); // 自己开过的，关了也不会又跟着父会话托管
  assert.deepEqual(all(), [1000, 0, 1000, 0]);
});

test('开关：关父会话时子会话都关掉，单独开过的也关；以后再开父会话，以前单独关过的也跟着托管；不相干的不动', (t) => {
  const m = family(t);
  const on = () => ['a', 'b', 'c', 'd', 'x'].filter((cli) => m.sinceForCli(cli) > 0).join('');
  m.set(FAMILY.x, true);
  m.set(FAMILY.b, true);
  m.set(FAMILY.a, true);
  m.set(FAMILY.a, false);
  assert.equal(on(), 'x');
  m.set(FAMILY.a, true);
  m.set(FAMILY.c, false);
  m.set(FAMILY.d, false);
  assert.equal(on(), 'abx');
  m.set(FAMILY.a, false);
  m.set(FAMILY.a, true);
  assert.equal(on(), 'abcdx');
});

test('开关：开一个会话时，它下面单独关过的子会话也跟着开，从那一刻算（不沿用早就开着的那一级的时间，不然等着的提问马上就被答掉）', (t) => {
  let now = 1000;
  const m = family(t, () => now);
  m.set(FAMILY.b, true);
  m.set(FAMILY.d, false);
  assert.equal(m.sinceForCli('d'), 0);
  now = 5000;
  m.set(FAMILY.a, true);
  assert.deepEqual(['a', 'b', 'd'].map((cli) => m.sinceForCli(cli)), [5000, 1000, 5000]);
});

test('开关：父会话的记录已经没了，照样能关掉子会话', (t) => {
  const lineage = ['local_b', 'local_gone'];
  const m = createManaged({ file: path.join(tempDir(t), 'managed.json'), log: quiet, lineageForCli: () => lineage, lineageOf: (id) => (id === 'local_b' ? lineage : []) });
  m.set(['local_gone'], true);
  assert.ok(m.sinceForCli('b') > 0);
  m.set(lineage, false);
  assert.equal(m.sinceForCli('b'), 0);
});

test('开关：文件坏了当没有；写不进去时开关不变、告诉调用方', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'managed.json');
  const logs = [];
  const make = (f) => createManaged({ file: f, log: (m) => logs.push(m), lineageForCli: () => ['local_a'] });
  for (const bad of ['{', '{}', '[]', '{"sessions":{"../x":1,"local_a":"昨天"}}']) {
    fs.writeFileSync(file, bad);
    assert.equal(make(file).sinceForCli('a'), 0, bad);
  }
  fs.writeFileSync(path.join(dir, 'plain'), '');
  const m = make(path.join(dir, 'plain', 'managed.json')); // 上一级是个文件，建不了目录
  assert.equal(m.set(['local_a'], true), false);
  assert.equal(m.sinceForCli('a'), 0);
  assert.ok(logs.some((l) => l.includes('记托管的会话失败')));
});

test('父子关系查到一次就记住；桌面端还没有记录的隔一阵再查，没有托管的会话时不查', (t) => {
  let now = 0;
  let calls = 0;
  let lineage = [];
  const m = createManaged({ file: path.join(tempDir(t), 'm.json'), log: quiet, now: () => now, lineageForCli: () => (calls++, lineage) });
  m.sinceForCli('x');
  assert.equal(calls, 0);
  now = 1;
  m.set(['local_a'], true);
  for (let i = 0; i < 5; i++) assert.equal(m.sinceForCli('x'), 0);
  assert.equal(calls, 1);
  lineage = ['local_b', 'local_a'];
  now = 20000;
  for (let i = 0; i < 5; i++) assert.equal(m.sinceForCli('x'), 1);
  assert.equal(calls, 2);
});

// ---------------------------------------------------------------- 到点作答

function setup(t, since, opts = {}) {
  const dir = tempDir(t);
  const logs = [];
  const allowed = [];
  const a = createApprovals({ log: (m) => logs.push(m), dir, managedSince: (sid) => (sid === 'cli-1' ? since : 0), onAllowed: (req) => allowed.push(req.id), ...opts });
  const pending = (req) => fs.writeFileSync(path.join(dir, `${req.id}.pending.json`), JSON.stringify(req));
  const done = (id) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(dir, `${id}.done.json`), 'utf8'));
    } catch {
      return null;
    }
  };
  return { a, logs, allowed, pending, done, dir };
}
const LONG_AGO = 1;
const question = q('选哪个？', ['A（推荐）', 'B']);

test('托管的会话：没到 10 分钟只标出什么时候自动选什么；到了写结果，从列表里消失', (t) => {
  const { a, pending, done, logs } = setup(t, LONG_AGO);
  const fresh = askReq([question], { createdAt: Date.now() - AUTO_MS + 60000 });
  const late = askReq([question], { id: 'bbbbbbbbbbbbbbbb', createdAt: Date.now() - AUTO_MS - 1 });
  pending(fresh);
  pending(late);
  a.refresh();
  assert.deepEqual(a.list.map((x) => x.id), [fresh.id]);
  assert.deepEqual(a.list[0].auto, { at: fresh.createdAt + AUTO_MS, text: '自动选「A（推荐）」' });
  assert.equal(done(fresh.id), null);
  const { at, ...outcome } = done(late.id);
  assert.deepEqual(outcome, { kind: 'answer', choice: 'allow', text: '', answers: { '选哪个？': 'A（推荐）' + PICKED_NOTE }, via: 'managed' });
  assert.ok(logs.some((l) => l.startsWith('托管：没人处理')));
});

test('没托管的会话等再久也不自动答，条目里没有 auto', (t) => {
  const { a, pending, done } = setup(t, LONG_AGO);
  const req = askReq([question], { sessionId: 'cli-2', createdAt: 1 });
  pending(req);
  a.refresh();
  assert.equal(a.list.length, 1);
  assert.equal('auto' in a.list[0], false);
  assert.equal(done(req.id), null);
});

test('提问已经等了很久才打开托管：从打开那一刻算 10 分钟，列表马上推给手机；关掉就去掉', (t) => {
  let since = 0;
  const { a, pending, done } = setup(t, 0, { managedSince: () => since });
  const req = askReq([question], { createdAt: 1000 });
  pending(req);
  a.refresh();
  let pushed = 0;
  a.onChange(() => pushed++);
  since = Date.now();
  a.refresh();
  assert.equal(done(req.id), null);
  assert.equal(a.list[0].auto.at, since + AUTO_MS);
  assert.equal(pushed, 1);
  a.refresh();
  assert.equal(pushed, 1, '没变化不重复推');
  since = 0;
  a.refresh();
  assert.equal('auto' in a.list[0], false);
  assert.equal(pushed, 2);
});

test('启动子会话到点自动允许，和手机上允许一样通知被控端；跑命令的审批一直等', (t) => {
  const { a, pending, done, allowed } = setup(t, LONG_AGO);
  const old = { kind: 'permission', sessionId: 'cli-1', cwd: '', params: [], createdAt: 1 };
  pending({ ...old, id: 'cccccccccccccccc', tool: START_TOOL });
  pending({ ...old, id: 'dddddddddddddddd', tool: 'Bash' });
  a.refresh();
  assert.equal(done('cccccccccccccccc').choice, 'allow');
  assert.equal(done('cccccccccccccccc').via, 'managed');
  assert.deepEqual(allowed, ['cccccccccccccccc']);
  assert.deepEqual(a.list.map((x) => [x.id, x.auto]), [['dddddddddddddddd', undefined]]);
  assert.equal(done('dddddddddddddddd'), null);
});

test('电脑上、手机上先答了的算数，到点不覆盖', (t) => {
  const { a, pending, done } = setup(t, LONG_AGO);
  const req = askReq([question], { createdAt: Date.now() - AUTO_MS + 50 });
  pending(req);
  a.refresh();
  assert.deepEqual(a.answer(req.id, { choice: 'allow', answers: { '选哪个？': 'B' } }), { ok: true });
  const end = Date.now() + 80;
  while (Date.now() < end);
  a.refresh();
  assert.equal(done(req.id).answers['选哪个？'], 'B');
  assert.equal(done(req.id).via, 'app');
});

test('Codex 的提问不归托管管', (t) => {
  const { a, pending, done } = setup(t, LONG_AGO);
  a.setCodex(true);
  const req = askReq([question], { provider: 'codex', createdAt: 1 });
  pending(req);
  a.refresh();
  assert.equal('auto' in a.list[0], false);
  assert.equal(done(req.id), null);
});

test('提醒带 auto：托管的会话到点自动选那一项并照做，没托管的不动', (t) => {
  const { a } = setup(t, LONG_AGO);
  const realNow = Date.now;
  t.after(() => (Date.now = realNow));
  const picked = [];
  const options = [{ label: '开始会话' }, { label: '忽略' }];
  a.notify('mine', { title: 'm', text: '要不要？', options, auto: { sessionId: 'cli-1', label: '开始会话' }, onAnswer: (l) => picked.push(['mine', l]) });
  a.notify('other', { title: 'o', text: '要不要？', options, auto: { sessionId: 'cli-2', label: '开始会话' }, onAnswer: (l) => picked.push(['other', l]) });
  a.notify('plain', { title: 'p', text: '看看', onAnswer: (l) => picked.push(['plain', l]) });
  assert.deepEqual(a.list.map((x) => x.auto?.text), ['自动选「开始会话」', undefined, undefined]);
  Date.now = () => realNow() + AUTO_MS + 1000;
  a.refresh();
  assert.deepEqual(picked, [['mine', '开始会话']]);
  assert.deepEqual(a.list.map((x) => x.title).sort(), ['o', 'p']);
});
