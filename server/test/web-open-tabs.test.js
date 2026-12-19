'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function element() {
  return {
    children: [], scrollTop: 0,
    append(...children) { this.children.push(...children); },
    set textContent(text) { this.children = []; this.text = text; },
    setAttribute(name, value) { this[name] = value; },
    addEventListener(name, cb) { this[name] = cb; },
    querySelector() { return null; },
  };
}

const window = {};
vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../../web/sessions.js'), 'utf8'), {
  window, document: { createElement: element },
});
const { createList, createOpenList, isCodexWindow } = window.RcSessions;
const claude = { hwnd: 1, codex: false, title: 'Codex · 讨论', closable: true };
const codex = { hwnd: 2, codex: true, title: 'Codex · 工单', closable: false };

function setup() {
  const box = element();
  const list = createOpenList({ box, drawCards: (rows) => box.append(...rows) });
  return {
    render: (windows, options) => list.render({ hostId: 'a', windows, ...options }),
    get cards() { return box.children.slice(1); },
    get tabs() { return box.children[0].children; },
    get active() { return this.tabs.findIndex((button) => button['aria-pressed'] === 'true'); },
    get labels() { return this.tabs.map((button) => button.text.trim().replace(/\s+/g, ' ')); },
    box,
  };
}

test('网页已打开按 codex 字段分组，仅旧版无字段时兼容主窗口标题', () => {
  assert.equal(isCodexWindow({ title: '普通窗口', codex: true }), true);
  assert.equal(isCodexWindow({ title: 'Codex', codex: false }), false);
  assert.equal(isCodexWindow({ title: 'Codex', closable: true }), false);
  assert.equal(isCodexWindow({ title: 'Codex · 讨论', closable: false }), true);
  assert.equal(isCodexWindow({ title: 'Codex' }), true);
  assert.equal(isCodexWindow({ title: 'Codex 介绍' }), false);
  assert.equal(isCodexWindow({}), false);
});

test('空列表仍有两页签，初次有窗口时默认选有内容的一边，切换电脑后重新确定', () => {
  const ui = setup();
  ui.render([], { emptyHint: '这台电脑不在线' });
  assert.deepEqual(ui.labels, ['Claude Code 0', 'Codex 0']);
  assert.equal(ui.cards[0].text, '这台电脑不在线');
  ui.render([codex]);
  assert.equal(ui.active, 1);
  assert.deepEqual(ui.labels, ['Claude Code 0', 'Codex 1']);
  assert.equal(ui.tabs[0].disabled, false);
  ui.tabs[0].click();
  assert.match(ui.cards[0].text, /Claude Code/);
  ui.render([codex, claude], { hostId: 'b' });
  assert.equal(ui.active, 1);
  ui.render([claude], { hostId: 'c' });
  assert.equal(ui.active, 0);
  assert.deepEqual(ui.labels, ['Claude Code 1', 'Codex 0']);
});

test('优先当前窗口，切换、后补缩略图、关闭和刷新保持手选来源及原窗口信息', () => {
  const ui = setup();
  const second = { hwnd: 3, title: '另一个窗口' };
  ui.render([claude, codex, second], { currentHwnd: 2 });
  assert.equal(ui.active, 1);
  assert.deepEqual(ui.labels, ['Claude Code 2', 'Codex 1']);
  assert.equal(ui.cards[0], codex);
  ui.box.scrollTop = 57;
  ui.tabs[0].click();
  assert.deepEqual(ui.cards, [claude, second]);
  const updated = { ...claude, thumb: 'data:image/jpeg;base64,x' };
  ui.render([codex, updated, second], { currentHwnd: 2 });
  assert.equal(ui.active, 0);
  assert.equal(ui.cards[0], updated);
  ui.render([codex, second]);
  assert.deepEqual(ui.cards, [second]);
  ui.render([codex]);
  assert.equal(ui.active, 0);
  assert.match(ui.cards[0].text, /Claude Code/);
  ui.tabs[1].click();
  assert.equal(ui.box.scrollTop, 57);
  assert.equal(ui.cards[0], codex);
});

test('全部会话保留按会话数计数、按项目显示和按原始会话打开', () => {
  const box = element();
  let opened;
  const list = createList({ box, load: () => null, onOpen: (s) => { opened = s; } });
  const session = { title: '待办' };
  const groups = [
    { key: 'a', name: '项目一', sessions: [{}, {}] },
    { key: 'codex:p', name: 'Codex · 项目二', sessions: [session] },
  ];
  list.render({ hostId: 'a', groups });
  const tabs = box.children[0].children;
  assert.deepEqual(tabs.map((b) => b.text.trim().replace(/\s+/g, ' ')), ['Claude Code 2', 'Codex 1']);
  tabs[1].click();
  assert.equal(box.children[1].children[0].children[1].children[0].text, '项目二');
  box.children[1].children[1].click();
  assert.equal(opened, session);
});
