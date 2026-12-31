'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createReminders, questionOf, latestPrompt, handoffDigest } = require('../approvals/codex-reminders');
const { createApprovals } = require('../approvals');
const { readThreads } = require('../sessions/codex');

const sid = '01999888-8888-7777-8888-111111111111';
const now = Date.now() - 2000;
function event(payload, at = now, type = 'event_msg') {
  return JSON.stringify({ timestamp: new Date(at).toISOString(), type, payload }) + '\n';
}
const confirm = { type: 'task_complete', turn_id: 'turn1',
  last_agent_message: '已完成测试。\n\n**是否确认提交 SVN，并回填 [工单 123](https://example.org/123) 为已解决？**' };
const question = { title: '是否也确认提交这次实测的文件？', options: ['确认提交', '暂不提交'] };
const item = { type: 'AgentMessage', id: 'call_01', delivery: 'async', questions: [question] };
const card = event({ type: 'item_completed', item });
const reply = (id) => event({ type: 'message', role: 'user', content: [{ type: 'input_text',
  text: '<send_user_message_question_reply>\n[{"questionItemId":"' + id + '"}]\n</send_user_message_question_reply>' }] }, now, 'response_item');

function fixture(t, submit, read = readThreads, withHandoff = false) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-reminder-'));
  const dir = path.join(home, 'sessions', '2026');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'rollout-test-' + sid + '.jsonl');
  fs.writeFileSync(file, event(confirm, now - 10000));
  const db = new DatabaseSync(path.join(home, 'state_5.sqlite'));
  db.exec('CREATE TABLE threads(id TEXT, originator TEXT, thread_source TEXT, archived INTEGER, cwd TEXT, title TEXT, updated_at INTEGER, rollout_path TEXT)');
  db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(sid, 'Codex Desktop', 'user', 0, home, '测试项目', now / 1000, file);
  const approvals = createApprovals({ log: () => {}, dir: path.join(home, 'approvals') });
  const opens = [];
  let clock = now - 1000;
  const handoffPath = withHandoff ? path.join(home, 'handoff.json') : undefined;
  const watchers = [];
  function start() {
    const watcher = createReminders({ approvals, home, handoffPath, open: (id) => opens.push(id), submit, read, now: () => clock });
    watchers.push(watcher);
    return watcher;
  }
  const watcher = start();
  t.after(() => {
    for (const w of watchers) w.setEnabled(false);
    db.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  function append(text) { fs.appendFileSync(file, text); watcher.poll(); }
  return { home, file, db, watcher, approvals, opens, append, advance: (ms) => { clock += ms; }, handoffPath, start };
}

function choose(approvals, id, label) {
  return approvals.answer(id, { choice: 'allow', answers: { [question.title]: label } });
}

function updateFixture(t, submit = () => assert.fail('升级不应代答'), read) {
  const f = fixture(t, submit, read, true);
  f.watcher.setEnabled(true, true);
  f.append(card);
  f.advance(2000);
  return f;
}

test('升级只交接原题摘要，网络和数据库恢复后重新绑定，必须由手机再次明确提交', async (t) => {
  let locked = false;
  const attempts = [];
  const f = updateFixture(t, (request) => {
    attempts.push(request);
    if (attempts.length === 1) throw new Error('提交状态未知');
    return { ok: true };
  }, (...args) => {
    if (locked) throw new Error('写锁');
    return readThreads(...args);
  });
  const old = f.approvals.list[0];
  // 不确定是否送到桌面时不能标为未发送，也不保存这次输入。
  assert.deepEqual(await choose(f.approvals, old.id, '之前的自填内容'), { ok: false, code: 'codex-unavailable' });
  f.watcher.stopForUpdate();
  assert.deepEqual(f.approvals.list, []);
  const stored = JSON.parse(fs.readFileSync(f.handoffPath, 'utf8'));
  assert.deepEqual(stored, { version: 1, savedAt: now + 1000, digests: [handoffDigest(sid, latestPrompt(card))] });
  assert.match(stored.digests[0], /^[0-9a-f]{64}$/);
  const next = f.start();
  next.setEnabled(true, false);
  locked = true;
  next.setEnabled(true, true);
  assert.deepEqual(f.approvals.list, []);
  locked = false;
  next.poll();
  const active = f.approvals.list[0];
  assert.ok(active.codexCard);
  assert.notEqual(active.id, old.id);
  assert.equal(fs.existsSync(f.handoffPath), false);
  next.poll();
  assert.deepEqual(f.approvals.list, [active]);
  assert.deepEqual(await choose(f.approvals, old.id, '确认提交'), { ok: false, code: 'gone' });
  assert.equal(attempts.length, 1);
  assert.deepEqual(await choose(f.approvals, active.id, '暂不提交'), { ok: true });
  assert.equal(attempts.length, 2);
  assert.equal(attempts[1].label, '暂不提交');
  assert.equal(attempts[1].callId, item.id);
  assert.equal(attempts[1].sessionId, sid);
  next.stopForUpdate();
  assert.equal(fs.existsSync(f.handoffPath), false);
});

test('收起、已答、离线、过期、停用及提交途中的题卡不交接', async (t) => {
  for (const state of ['dismissed', 'answered', 'offline', 'expired', 'disabled', 'busy', 'notice']) {
    const gate = Promise.withResolvers();
    const f = updateFixture(t, () => gate.promise);
    const id = f.approvals.list[0].id;
    let pending;
    if (state === 'dismissed') f.approvals.answer(id, { choice: 'deny' });
    if (state === 'answered') fs.appendFileSync(f.file, reply(item.id));
    if (state === 'offline') f.watcher.setEnabled(true, false);
    if (state === 'expired') f.advance(3600000);
    if (state === 'disabled') f.watcher.setEnabled(false);
    if (state === 'busy') pending = choose(f.approvals, id, '确认提交');
    if (state === 'notice') f.append(event(confirm, now + 1000));
    f.watcher.stopForUpdate();
    assert.equal(fs.existsSync(f.handoffPath), false, state);
    gate.resolve({ ok: false, code: 'codex-unavailable' });
    await pending;
    f.advance(1000);
    f.start().setEnabled(true, true);
    assert.deepEqual(f.approvals.list, [], state);
  }
});

test('升级期间已答复、换题或同号改选项，重放也不恢复，其他会话同题不补推', (t) => {
  const changed = event({ type: 'item_completed', item: { ...item, questions: [{ ...question, options: ['确认提交', '以后'] }] } });
  for (const more of [reply(item.id), reply(item.id) + card, changed, changed + card,
    event({ type: 'item_completed', item }, now + 1), event({ type: 'turn_aborted' }), reply(item.id).slice(0, -1)]) {
    const f = updateFixture(t);
    f.watcher.stopForUpdate();
    fs.appendFileSync(f.file, more);
    const other = secondThread(f, question);
    fs.writeFileSync(other, card); // 同一时刻、相同题号和选项，只有会话不同
    const next = f.start();
    next.setEnabled(true, true);
    next.poll();
    assert.deepEqual(f.approvals.list, []);
    assert.equal(fs.existsSync(f.handoffPath), false);
  }
});

test('只消费一次交接，正常关闭或重新开启不恢复，交接不延长原题有效期', (t) => {
  for (const state of ['normal', 'disabled', 'offline', 'consumed', 'bad', 'timeout', 'ttl']) {
    const f = updateFixture(t);
    if (state === 'ttl') f.advance(3598000);
    if (state === 'normal') f.watcher.setEnabled(false);
    else f.watcher.stopForUpdate();
    const next = f.start();
    if (state === 'disabled') next.setEnabled(false);
    if (state === 'offline') {
      next.setEnabled(true, false);
      next.setEnabled(false);
    }
    if (state === 'bad') fs.writeFileSync(f.handoffPath, 'invalid');
    if (state === 'timeout') f.advance(5 * 60000 + 1);
    next.setEnabled(true, true);
    if (state === 'consumed' || state === 'ttl') {
      assert.equal(f.approvals.list.length, 1);
      if (state === 'consumed') {
        f.approvals.answer(f.approvals.list[0].id, { choice: 'deny' });
        next.setEnabled(false);
        next.setEnabled(true, true);
      } else f.advance(2000);
      next.poll();
    }
    assert.deepEqual(f.approvals.list, [], state);
    assert.equal(fs.existsSync(f.handoffPath), false, state);
  }
});

test('恢复的卡片仍需在每次提交前核验原会话，桌面已答则阻止发送', async (t) => {
  let attempts = 0;
  const f = updateFixture(t, () => { attempts++; return { ok: true }; });
  f.watcher.stopForUpdate();
  const next = f.start();
  next.setEnabled(true, true);
  const id = f.approvals.list[0].id;
  fs.appendFileSync(f.file, reply(item.id));
  assert.deepEqual(await choose(f.approvals, id, '确认提交'), { ok: false, code: 'codex-stale' });
  assert.equal(attempts, 0);
  next.poll();
  assert.deepEqual(f.approvals.list, []);
});

test('原样显示单题的三个选项，拒绝空答、非法字符、超长和多选，失败后原卡可重试', async (t) => {
  const attempts = [];
  const { watcher, approvals, append, opens } = fixture(t, async (request) => {
    attempts.push(request);
    return attempts.length === 1 ? { ok: false, code: 'locked' } : { ok: true };
  });
  watcher.setEnabled(true, true);
  const options = ['仅测试', { label: '确认提交', description: '仅提交已测试的改动' }, '暂不提交'];
  append(event({ type: 'item_completed', item: { ...item, questions: [{ title: question.title, options }] } }));
  const n = approvals.list[0], q = n.questions[0];
  assert.equal(n.codexCard, true);
  assert.equal(n.codexNotice, undefined);
  assert.equal(n.codexFreeText, true);
  assert.equal(q.question, question.title);
  assert.deepEqual(q.options.map((o) => o.label), ['仅测试', '确认提交', '暂不提交']);
  assert.equal(q.options[1].description, options[1].description);
  for (const invalid of [2, ' \n ', '\u200b', 'a\0b', 'a'.repeat(2001), ['确认提交']]) {
    assert.deepEqual(await choose(approvals, n.id, invalid), { ok: false, code: 'bad' });
  }
  assert.equal(attempts.length, 0);
  assert.deepEqual(await choose(approvals, n.id, '确认提交'), { ok: false, code: 'locked' });
  assert.equal(attempts[0].current(), true);
  watcher.poll();
  assert.deepEqual(approvals.list, [n]);
  assert.deepEqual(await choose(approvals, n.id, '暂不提交'), { ok: true });
  const { current, ...sent } = attempts[1];
  assert.deepEqual(sent, { sessionId: sid, callId: item.id, question: question.title, options: ['仅测试', '确认提交', '暂不提交'], label: '暂不提交' });
  assert.equal(current(), false);
  watcher.poll();
  assert.deepEqual(approvals.list, []);
  assert.deepEqual(opens, []);
});

test('自填文字与选项分开传递，不会将数字当成选项序号，收到确认才收起', async (t) => {
  const attempts = [];
  const { watcher, approvals, append } = fixture(t, async (request) => {
    attempts.push(request);
    return { ok: attempts.length === 2, code: 'codex-stale' };
  });
  watcher.setEnabled(true, true);
  append(event({ type: 'item_completed', item }));
  const n = approvals.list[0];
  assert.equal((await choose(approvals, n.id, '2')).code, 'codex-stale');
  assert.equal(attempts[0].text, '2');
  assert.equal(attempts[0].label, undefined);
  assert.equal(approvals.list[0].id, n.id);
  assert.deepEqual(await choose(approvals, n.id, '  两项都不选\r\n请再说明一下 🙂 '), { ok: true });
  assert.equal(attempts[1].text, '两项都不选\n请再说明一下 🙂');
  assert.equal(attempts[1].label, undefined);
  assert.deepEqual(approvals.list, []);
});

test('在两次轮询之间已收到桌面答案，发送前立即核对文件并拒绝旧卡', async (t) => {
  let submitted = 0;
  const { file, watcher, approvals, append } = fixture(t, async () => { submitted++; return { ok: true }; });
  watcher.setEnabled(true, true);
  append(card);
  const id = approvals.list[0].id;
  fs.appendFileSync(file, reply(item.id));
  assert.deepEqual(await choose(approvals, id, '暂不提交'), { ok: false, code: 'codex-stale' });
  assert.equal(submitted, 0);
  watcher.poll();
  assert.deepEqual(approvals.list, []);
});

const toolOutput = (size) => event({ type: 'function_call_output', output: 'x'.repeat(size) }, now, 'response_item');

test('作答前连续追读多个轮询块，普通工具输出、无题进度和同一事件重放都保留待答卡', async (t) => {
  let submitted = 0;
  const { file, watcher, approvals, append } = fixture(t, async ({ current }) => {
    submitted++;
    fs.appendFileSync(file, toolOutput(320000) + card);
    return { ok: current() };
  });
  watcher.setEnabled(true, true);
  append(card);
  const n = approvals.list[0];
  append(event({ type: 'item_completed', item: { ...item, id: 'progress', questions: [] } }) + card);
  assert.deepEqual(approvals.list, [n]);
  fs.appendFileSync(file, toolOutput(330000) + event({ type: 'token_count' }) + toolOutput(340000));
  assert.deepEqual(await choose(approvals, n.id, '暂不提交'), { ok: true });
  assert.equal(submitted, 1);
  assert.deepEqual(approvals.list, []);
});

test('多块工具输出中间已收到答复，即使尾部重放原题也绝不重复提交', async (t) => {
  let submitted = 0;
  const { watcher, approvals, file, append } = fixture(t, () => { submitted++; return { ok: true }; });
  watcher.setEnabled(true, true);
  append(card);
  const n = approvals.list[0];
  fs.appendFileSync(file, toolOutput(310000) + reply(item.id) + toolOutput(320000) + card);
  assert.deepEqual(await choose(approvals, n.id, '暂不提交'), { ok: false, code: 'codex-stale' });
  assert.equal(submitted, 0);
  for (let i = 0; i < 5; i++) watcher.poll();
  assert.deepEqual(approvals.list, []);
});

test('同一题号只有时间和题目完整一致才复用，空问题列表独立出现也不清题', async (t) => {
  const pending = latestPrompt(card);
  assert.equal(latestPrompt(card, pending), pending);
  assert.equal(latestPrompt(event({ type: 'item_completed', item: { ...item, questions: [] } }), pending), pending);
  assert.notEqual(latestPrompt(event({ type: 'item_completed', item }, now + 1), pending), pending);
  const changed = event({ type: 'item_completed', item: { ...item, questions: [{ ...question, options: ['确认提交', '稍后'] }] } });
  const { watcher, approvals, file, append } = fixture(t, () => ({ ok: true }));
  watcher.setEnabled(true, true);
  append(card);
  const n = approvals.list[0];
  fs.appendFileSync(file, changed);
  assert.deepEqual(await choose(approvals, n.id, '确认提交'), { ok: false, code: 'codex-stale' });
  watcher.poll();
  assert.deepEqual(approvals.list, []);
});

test('追读超限或末行不完整先阻止发送，轮询追平且末行完整后可重试', async (t) => {
  let submitted = 0;
  const { watcher, approvals, file, append } = fixture(t, () => { submitted++; return { ok: true }; });
  watcher.setEnabled(true, true);
  append(card);
  const n = approvals.list[0];
  const answer = () => choose(approvals, n.id, '暂不提交');
  const tail = event({ type: 'token_count' });
  fs.appendFileSync(file, toolOutput(2 * 1024 * 1024) + tail.slice(0, -4));
  assert.deepEqual(await answer(), { ok: false, code: 'codex-unavailable', notSent: true });
  for (let i = 0; i < 10; i++) watcher.poll();
  assert.deepEqual(await answer(), { ok: false, code: 'codex-unavailable', notSent: true });
  assert.equal(submitted, 0);
  fs.appendFileSync(file, tail.slice(-4));
  assert.deepEqual(await answer(), { ok: true });
  assert.equal(submitted, 1);
});

test('初次读取或桌面提交前复核遇到临时写锁，均返回暂不可用，恢复后可重试', async (t) => {
  let locked = false, attempts = 0;
  const { watcher, approvals, append } = fixture(t, ({ current }) => {
    locked = ++attempts === 1;
    return current() ? { ok: true } : { ok: false, code: 'codex-stale' };
  }, (...args) => {
    if (locked) throw new Error('database is locked');
    return readThreads(...args);
  });
  watcher.setEnabled(true, true);
  append(card);
  const answer = () => choose(approvals, approvals.list[0].id, '暂不提交');
  locked = true;
  assert.deepEqual(await answer(), { ok: false, code: 'codex-unavailable', notSent: true });
  assert.equal(attempts, 0);
  locked = false;
  assert.deepEqual(await answer(), { ok: false, code: 'codex-unavailable', notSent: true });
  assert.equal(attempts, 1);
  locked = false;
  assert.deepEqual(await answer(), { ok: true });
  assert.equal(attempts, 2);
});

test('发送途中重新核对回答、在线开关、归档及有效期，不允许重复提交', async (t) => {
  let check, finish;
  const { file, db, watcher, approvals, append, advance } = fixture(t, ({ current }) => {
    check = current;
    return new Promise((resolve) => { finish = resolve; });
  });
  watcher.setEnabled(true, true);
  append(card);
  const id = approvals.list[0].id;
  const pending = choose(approvals, id, '暂不提交');
  assert.deepEqual(await choose(approvals, id, '确认提交'), { ok: false, code: 'busy' });
  assert.equal(check(), true);
  fs.appendFileSync(file, event({ type: 'token_count' }));
  assert.equal(check(), true);
  watcher.setEnabled(true, false);
  assert.equal(check(), false);
  watcher.setEnabled(true, true);
  assert.equal(check(), true);
  db.exec('UPDATE threads SET archived = 1');
  assert.equal(check(), false);
  db.exec('UPDATE threads SET archived = 0');
  assert.equal(check(), true);
  advance(3605000);
  assert.equal(check(), false);
  advance(-3605000);
  fs.appendFileSync(file, event({ type: 'turn_aborted' }));
  assert.equal(check(), false);
  watcher.setEnabled(false);
  assert.equal(check(), false);
  finish({ ok: false, code: 'codex-stale' });
  assert.deepEqual(await pending, { ok: false, code: 'codex-stale' });
  assert.deepEqual(approvals.list, []);
});

function secondThread({ home, file, db, watcher }, q) {
  const secondId = sid.slice(0, -1) + '2';
  const secondFile = path.join(path.dirname(file), 'rollout-test-' + secondId + '.jsonl');
  fs.writeFileSync(secondFile, event({ type: 'item_completed', item: { ...item, id: 'call_02', questions: [q].flat() } }));
  db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(secondId, 'Codex Desktop', 'user', 0, home, '另一项目', now / 1000, secondFile);
  watcher.poll();
  return secondFile;
}

test('不同会话的同题同选项不能区分，拒绝发送，收起不会代答', async (t) => {
  let submitted = 0;
  const f = fixture(t, async () => { submitted++; return { ok: true }; });
  const { watcher, approvals, append, opens } = f;
  watcher.setEnabled(true, true);
  append(card);
  const first = approvals.list[0];
  secondThread(f, question);
  assert.equal(approvals.list.length, 2);
  assert.deepEqual(await choose(approvals, first.id, '确认提交'), { ok: false, code: 'codex-stale' });
  assert.deepEqual(await approvals.answer(first.id, { choice: 'deny' }), { ok: true });
  assert.equal(approvals.list.length, 1);
  assert.deepEqual(opens, []);
  assert.equal(submitted, 0);
});

test('行内代码与空白规整后跨会话显示相同则拒绝，消除歧义后仍用原题和原选项提交', async (t) => {
  const attempts = [];
  const f = fixture(t, async ({ current, ...request }) => {
    attempts.push(request);
    return { ok: true };
  });
  const { watcher, approvals, append } = f;
  const title = '确认\t`src/a_b-2` 与 `step >= 10`？';
  const options = ['确认  10 项', '暂缓'];
  watcher.setEnabled(true, true);
  append(event({ type: 'item_completed', item: { ...item, questions: [{ title, options }] } }));
  const first = approvals.list[0];
  assert.equal(first.questions[0].question, title);
  assert.deepEqual(first.questions[0].options.map((o) => o.label), options);
  const send = (key) => approvals.answer(first.id, { choice: 'allow', answers: { [key]: options[0] } });
  const visible = '确认 src/a_b-2 与 step >= 10？';
  assert.deepEqual(await send(visible), { ok: false, code: 'bad' });
  const secondFile = secondThread(f, { title: visible, options: ['确认 10 项', ' 暂缓 '] });
  assert.equal(approvals.list.length, 2);
  assert.deepEqual(await send(title), { ok: false, code: 'codex-stale' });
  assert.deepEqual(attempts, []);
  fs.appendFileSync(secondFile, reply('call_02'));
  watcher.poll();
  assert.deepEqual(await send(title), { ok: true });
  assert.deepEqual(attempts, [{ sessionId: sid, callId: item.id, question: title, options, label: options[0] }]);
});

test('一张卡的两个问题逐题传给手机，只接收完整原选项，按页序一次提交', async (t) => {
  const attempts = [];
  const { watcher, approvals, append } = fixture(t, async ({ current, ...data }) => {
    attempts.push(data);
    return { ok: true };
  });
  const second = { title: '使用哪种格式？', options: ['文本', '图片'] };
  watcher.setEnabled(true, true);
  append(event({ type: 'item_completed', item: { ...item, questions: [question, second] } }));
  const n = approvals.list[0];
  assert.equal(n.codexCard, true);
  assert.equal(n.codexFreeText, undefined);
  assert.deepEqual(n.questions.map(q => q.header), ['第 1 题，共 2 题', '第 2 题，共 2 题']);
  assert.deepEqual(n.questions.map(q => ({ title: q.question, options: q.options.map(o => o.label) })), [question, second]);
  const send = (answers) => approvals.answer(n.id, { choice: 'allow', answers });
  const valid = { [second.title]: '图片', [question.title]: '确认提交' };
  for (const invalid of [{ [question.title]: '确认提交' }, { ...valid, extra: 'x' },
    ...['', ' ', '2', '确认提交', ['图片'], null].map(a => ({ ...valid, [second.title]: a }))]) {
    assert.deepEqual(await send(invalid), { ok: false, code: 'bad' });
  }
  assert.deepEqual(attempts, []);
  const pending = send(valid);
  assert.deepEqual(await send(valid), { ok: false, code: 'busy' });
  assert.deepEqual(await pending, { ok: true });
  assert.deepEqual(attempts, [{ sessionId: sid, callId: item.id, pages: [
    { question: question.title, options: question.options, label: '确认提交' },
    { question: second.title, options: second.options, label: '图片' },
  ] }]);
  assert.deepEqual(approvals.list, []);
  assert.deepEqual(await send(valid), { ok: false, code: 'gone' });
});

test('另一会话的同页题目和选项相同时停止，收起多题不替用户跳过或发送', async (t) => {
  const f = fixture(t, () => assert.fail('不应提交'));
  const second = { title: '第二题？', options: ['A', 'B'] };
  f.watcher.setEnabled(true, true);
  f.append(event({ type: 'item_completed', item: { ...item, questions: [question, second] } }));
  const n = f.approvals.list[0];
  secondThread(f, [{ ...question, title: '不同的第一题？' }, second]);
  const answers = { [question.title]: '暂不提交', [second.title]: 'A' };
  assert.deepEqual(await f.approvals.answer(n.id, { choice: 'allow', answers }), { ok: false, code: 'codex-stale' });
  assert.deepEqual(await f.approvals.answer(n.id, { choice: 'deny' }), { ok: true });
  assert.deepEqual(f.opens, []);
});

test('混合题型、多选和不可唯一匹配的题目或选项仅作提醒，敏感问题不展示', (t) => {
  const { watcher, approvals, append } = fixture(t, () => { throw new Error('不应调用'); });
  watcher.setEnabled(true, true);
  const unsupported = [
    [question, { ...question, title: '另一题？', multiSelect: true }], [{ ...question, multiSelect: true }],
    [question, { ...question, title: '另一题？', options: [] }], [question, { ...question, title: ' ' + question.title }],
    [{ ...question, multi_select: true }], [{ ...question, options: ['唯一选项'] }],
    [{ ...question, options: ['相同', '相同'] }], [{ ...question, options: ['重复', ' 重复'] }],
  ];
  for (const [i, questions] of unsupported.entries()) {
    append(event({ type: 'item_completed', item: { ...item, id: 'unsupported_' + i, questions } }));
    const n = approvals.list[0];
    assert.equal(n.codexCard, undefined);
    assert.equal(n.codexFreeText, undefined);
    assert.equal(n.questions[0].options[0].label, '在电脑上打开会话');
  }
  append(event({ type: 'item_completed', item: { ...item, questions: [{ ...question, isSecret: true }] } }));
  assert.deepEqual(approvals.list, []);
  append(event(confirm));
  assert.equal(approvals.list[0].codexCard, undefined);
});

test('只取最终回复的末句，去除 Markdown 和链接', () => {
  assert.equal(questionOf(confirm.last_agent_message), '是否确认提交 SVN，并回填 工单 123 为已解决？');
  assert.equal(questionOf('完成了。需要我继续发布吗？'), '需要我继续发布吗？');
  assert.equal(questionOf('Should I deploy this change?'), 'Should I deploy this change?');
  for (const msg of ['是否确认提交？\n已处理。', '为什么失败？', '> 是否确认提交？', '~~~\n是否确认提交？', '是否确认？\n~~~', '是否确认 https://example.org?']) {
    assert.equal(questionOf(msg), '');
  }
  assert.equal(latestPrompt(event({ type: 'agent_message', message: '是否确认提交？' })), null);
  assert.equal(latestPrompt(event(confirm) + event({ type: 'task_started' })), null);
});

test('等待异步卡片的真实回复，不把工具返回当成用户选择，忽略无关回复和敏感问题', () => {
  const prompt = latestPrompt(card + event({ type: 'function_call_output', call_id: item.id }, now, 'response_item') + reply('call_02'));
  assert.equal(prompt.text, question.title + '\n1. 确认提交\n2. 暂不提交');
  assert.equal(latestPrompt(reply(item.id), prompt), null);
  assert.equal(latestPrompt(event({ type: 'turn_aborted' }), prompt), null);
  assert.equal(latestPrompt(event({ type: 'item_completed', item: { ...item, questions: [{ ...question, isSecret: true }] } })), null);
  assert.equal(latestPrompt(card + event({ type: 'task_complete', turn_id: 't', last_agent_message: '完成' })), null);
});

test('默认关闭，无历史补推，开启后增量扫描、去重、撤回，列表中不暴露文件路径', (t) => {
  const { home, watcher, approvals, append, opens } = fixture(t);
  assert.equal(readThreads(home)[0].rollout_path, undefined);
  watcher.setEnabled(true, true);
  assert.deepEqual(approvals.list, []);
  append(card.slice(0, -5));
  assert.deepEqual(approvals.list, []);
  append(card.slice(-5));
  const first = approvals.list[0];
  assert.equal(first.provider, 'codex');
  assert.equal(first.kind, 'ask');
  assert.match(first.questions[0].question, /2\. 暂不提交/);
  assert.equal(JSON.stringify(first).includes('rollout-test-'), false);
  watcher.poll();
  append(event({ type: 'token_count' }));
  assert.deepEqual(approvals.list, [first]);
  append(reply('call_01'));
  assert.deepEqual(approvals.list, []);
  assert.deepEqual(approvals.answer(first.id, {}), { ok: false, code: 'gone' });
  append(event(confirm));
  const second = approvals.list[0];
  assert.ok(second);
  assert.doesNotMatch(second.questions[0].question, /example|已完成测试/);
  assert.equal(second.codexNotice, true);
  for (const answers of [{}, { [second.questions[0].question]: '确认提交' },
    { [second.questions[0].question]: '在电脑上打开会话', extra: '继续' }]) {
    assert.deepEqual(approvals.answer(second.id, { choice: 'allow', answers }), { ok: false, code: 'bad' });
    assert.deepEqual(approvals.list, [second]);
  }
  assert.deepEqual(approvals.answer(second.id, { choice: 'deny' }), { ok: true });
  watcher.poll();
  assert.deepEqual(opens, []);
  assert.deepEqual(approvals.list, []);
});

test('Windows 持续写入时即使修改时间早于开启时刻也能提醒，历史问句仍过滤', (t) => {
  const { watcher, file, approvals } = fixture(t);
  const old = new Date(now - 3600000);
  function write(text) {
    fs.appendFileSync(file, text);
    fs.utimesSync(file, old, old);
    watcher.poll();
  }
  write(event({ type: 'item_completed', item }, now - 2000));
  watcher.setEnabled(true, true);
  assert.deepEqual(approvals.list, []);
  write(card);
  assert.equal(approvals.list.length, 1);
  assert.match(approvals.list[0].questions[0].question, /暂不提交/);
  write(reply(item.id));
  assert.deepEqual(approvals.list, []);
  write(event(confirm));
  assert.equal(approvals.list.length, 1);
});

test('单行工具输出超出读取上限仍保留卡片，后续可识别答复', (t) => {
  const { watcher, approvals, append } = fixture(t);
  watcher.setEnabled(true, true);
  append(card);
  const first = approvals.list[0];
  assert.ok(first);
  append(event({ type: 'function_call_output', output: 'x'.repeat(332105) }, now, 'response_item'));
  assert.deepEqual(approvals.list, [first]);
  watcher.poll();
  assert.deepEqual(approvals.list, [first]);
  append(reply(item.id));
  assert.deepEqual(approvals.list, []);
});

test('增量分轮读取，保留跨块的中文问题；同批已答复的卡片不提醒', (t) => {
  const { watcher, approvals, append } = fixture(t);
  watcher.setEnabled(true, true);
  const pad = ' '.repeat(256 * 1024 - 128) + '\n';
  append(pad + card);
  assert.deepEqual(approvals.list, []);
  watcher.poll();
  assert.equal(approvals.list.length, 1);
  assert.match(approvals.list[0].questions[0].question, /暂不提交/);
  append(reply(item.id));
  const second = { ...item, id: 'call_02' };
  append(event({ type: 'item_completed', item: second }) + ' '.repeat(256 * 1024) + '\n' + reply(second.id));
  for (let i = 0; i < 4; i++) {
    assert.deepEqual(approvals.list, []);
    watcher.poll();
  }
});

test('仅显式打开会话时发起本机导航，不把任何文本发到 Codex，关闭开关清空提醒', (t) => {
  const { watcher, approvals, append, opens } = fixture(t);
  watcher.setEnabled(true, true);
  append(card);
  const n = approvals.list[0], q = n.questions[0];
  assert.equal(n.codexNotice, true);
  assert.equal(q.options[0].label, '在电脑上打开会话');
  approvals.answer(n.id, { choice: 'allow', answers: { [q.question]: q.options[0].label } });
  assert.deepEqual(opens, ['codex:' + sid]);
  append(event(confirm));
  assert.equal(approvals.list.length, 1);
  watcher.setEnabled(false);
  assert.deepEqual(approvals.list, []);
});

test('不读取其他来源、归档、目录外的记录，超时回收待办', (t) => {
  const { home, file, db, watcher, append, approvals, advance } = fixture(t);
  watcher.setEnabled(true, true);
  db.exec("UPDATE threads SET thread_source = 'guardian_review'");
  append(card);
  assert.equal(approvals.list.length, 0);
  const other = path.join(home, path.basename(file));
  fs.copyFileSync(file, other);
  db.prepare("UPDATE threads SET thread_source = 'user', rollout_path = ?").run(other);
  watcher.poll();
  assert.equal(approvals.list.length, 0);
  db.prepare('UPDATE threads SET rollout_path = ?').run(file);
  watcher.poll();
  assert.equal(approvals.list.length, 1);
  db.exec('UPDATE threads SET archived = 1');
  watcher.poll();
  assert.equal(approvals.list.length, 0);
  db.exec('UPDATE threads SET archived = 0');
  append(event(confirm));
  assert.equal(approvals.list.length, 1);
  advance(3605000);
  watcher.poll();
  assert.equal(approvals.list.length, 0);
});
