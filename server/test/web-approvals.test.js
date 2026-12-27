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
