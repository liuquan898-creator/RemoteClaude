'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function element(tag) {
  return {
    tag, children: [], value: '', dataset: {}, classList: { toggle() {} },
    append(...children) { this.children.push(...children); },
    insertBefore(child) { this.children.unshift(child); },
    setAttribute(name, value) { this[name] = value; },
    addEventListener(name, cb) { this[name] = cb; },
  };
}

const window = {};
vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../../web/approvals.js'), 'utf8'), {
  window, document: { createElement: element },
});
const { createPanel, normalize } = window.RcApprovals;
const question = '要继续吗？';
const options = [{ label: '在电脑上打开会话' }, { label: '收起提醒' }];

function render(flags) {
  const list = element('div');
  const calls = [];
  const panel = createPanel({ list, onAnswer: (...args) => calls.push(args) });
  const item = normalize({ id: 'a', kind: 'ask', provider: 'codex', tool: '会话提醒',
    questions: [{ question, options }], ...flags });
  panel.update([{ hostId: 'pc', item }]);
  const walk = (e) => [e, ...e.children.flatMap(walk)];
  const find = (tag) => walk(list).filter((e) => e.tag === tag);
  return { item, calls, find };
}

test('仅提醒只有主机提供的操作，兼容旧版，点击直接回传原始标签', () => {
  for (const flags of [{}, { codexNotice: true, tool: '提醒' }]) {
    const { item, find, calls } = render(flags);
    assert.equal(item.codexNotice, true);
    assert.equal(find('textarea').length, 0);
    assert.equal(find('input').length, 0);
    assert.deepEqual(find('button').map((b) => b.textContent), options.map((o) => o.label));
    for (const b of find('button')) {
      b.click();
      assert.deepEqual(JSON.parse(JSON.stringify(calls.pop())), ['pc', 'a', 'allow', '', { [question]: b.textContent }]);
    }
  }
});

test('普通提问、权限审批和可回答的桌面卡片不走仅提醒', () => {
  for (const flags of [{ tool: 'request_user_input' }, { provider: 'claude', codexNotice: true }, { codexNotice: false },
    { codexCard: true, codexFreeText: true }]) {
    const { item, find } = render(flags);
    assert.equal(item.codexNotice, false);
    assert.equal(find('textarea').length, 1);
    assert.ok(find('button').some((b) => b.textContent === '提交'));
  }
  assert.equal(render({ kind: 'permission', codexNotice: true }).item.codexNotice, false);
});

// 直接运行 app.js 的审批逻辑，只替换界面、网络和时钟。
const app = fs.readFileSync(path.resolve(__dirname, '../../web/app.js'), 'utf8');
const approvalCode = app.slice(app.indexOf('  const approvalsByHost ='), app.indexOf('  function focusApprovalWhenReady('));

function submission(flags = {}) {
  const messages = [], toasts = [], timers = new Set();
  let onAnswer, busy;
  const item = normalize({ id: 'q', kind: 'ask', provider: 'codex', codexCard: true,
    questions: [{ question, options }], ...flags });
  const { list, result } = vm.runInNewContext(approvalCode + `
    ({ list(items) { approvalsByHost.set('pc', items); publishApprovals(); }, result: onApprovalResult })
  `, {
    RcApprovals: { createPanel(panel) {
      onAnswer = panel.onAnswer;
      return { update(entries, { answering }) { busy = answering.has('q'); } };
    } },
    el: { apprTitle: {}, apprEmpty: {}, btnAppr: {}, apprCount: {}, approvals: { hidden: true } },
    document: {}, hosts: [], copyText() {}, tryPendingFocus() {}, openNewSinceHidden() {}, renderHostUi() {},
    authed: true, WebSocket: { OPEN: 1 }, ws: { readyState: 1 },
    send(msg) { messages.push(msg); }, toast(text) { toasts.push(text); },
    setTimeout(fn, ms) { assert.equal(ms, 20000); timers.add(fn); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
  });
  list([item]);
  return {
    get busy() { return busy; }, toasts, timers, list, result,
    answer(choice = 'allow') {
      onAnswer('pc', 'q', choice, '', choice === 'allow' ? { [question]: options[0].label } : null);
      const { req, id, host } = messages.at(-1);
      assert.ok(req);
      assert.equal(busy, true);
      return { host, id, req, ok: false, code: 'codex-unavailable' };
    },
    timeout() {
      const [timer] = timers;
      timers.delete(timer);
      timer();
    },
  };
}

test('只有电脑明确确认本次没有发出时，网页才提示重试 Codex 答案', () => {
  const ui = submission();
  for (const flags of [{}, { notSent: false }, { notSent: 'true' }, { notSent: true }]) {
    ui.result({ ...ui.answer(), ...flags });
    assert.equal(ui.busy, false);
    assert.equal(ui.timers.size, 0);
    const message = ui.toasts.pop();
    if (flags.notSent === true) assert.match(message, /未发出.*Codex 窗口.*重试/);
    else assert.match(message, /先查看.*Codex 原会话.*勿重复提交/);
  }
});

test('20 秒未收到确认仅对 Codex 作答提醒核对，收起、仅提醒及其他审批仍可重试', () => {
  const ui = submission();
  ui.answer();
  ui.timeout();
  assert.equal(ui.busy, false);
  assert.match(ui.toasts[0], /先查看.*Codex 原会话.*勿重复提交/);
  for (const [flags, choice] of [[{}, 'deny'], [{ codexCard: false, codexNotice: true }],
    [{ provider: 'claude' }], [{ kind: 'permission' }]]) {
    const other = submission(flags);
    other.answer(choice);
    other.timeout();
    assert.deepEqual(other.toasts, ['没收到电脑的确认，可以再答一次']);
  }
});

test('同一题再次作答，迟到的旧回执、旧定时器或另一台电脑的回执不解除等待', () => {
  const ui = submission();
  const old = ui.answer();
  const [oldTimer] = ui.timers;
  ui.timeout();
  ui.toasts.length = 0;
  const current = ui.answer();
  assert.notEqual(old.req, current.req);
  ui.result(old);
  oldTimer();
  ui.result({ ...current, host: 'other' });
  ui.result({ ...current, id: 'another' });
  assert.equal(ui.busy, true);
  assert.equal(ui.timers.size, 1);
  assert.deepEqual(ui.toasts, []);
  ui.result({ ...current, ok: true });
  assert.equal(ui.busy, false);
  assert.equal(ui.timers.size, 0);
  assert.deepEqual(ui.toasts, []);
});

test('电脑撤下问题时取消定时器，旧回执不弹提示', () => {
  const ui = submission();
  const reply = ui.answer();
  ui.list([]);
  ui.result(reply);
  assert.equal(ui.busy, false);
  assert.equal(ui.timers.size, 0);
  assert.deepEqual(ui.toasts, []);
});
