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
const { createList, createOpenList, isCodexWindow, managedPrompt, newSessionText, windowSelect,
  showCloseButton, closeResultText } = window.RcSessions;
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

test('只有明确可关闭的 Codex 独立窗口显示关闭按钮，拒绝时提示核对', () => {
  const popout = { ...codex, closable: true };
  assert.equal(isCodexWindow(popout), true);
  assert.equal(showCloseButton(popout), true);
  for (const closable of [false, undefined, null, 'true']) {
    assert.equal(showCloseButton({ ...codex, closable }), false);
  }
  assert.equal(showCloseButton({ title: 'Codex · 旧版' }), false);
  assert.equal(showCloseButton({ title: 'Claude · 旧版' }), true);
  assert.equal(showCloseButton({ ...claude, closable: false }), false);
  assert.match(closeResultText(true, '', popout.title, true), /聊天记录已保留/);
  assert.match(closeResultText(false, 'not-closable', popout.title, true), /Codex 独立窗口/);
  assert.match(closeResultText(false, 'codex-changed', popout.title, true), /窗口未关闭/);
});

test('Codex 历史会话的 select 保留电脑核验的聊天编号，手选与旧版不附带', () => {
  const id = 'codex:01949b23-8fff-7f6b-96af-360f22e9cd44';
  const msg = (manual, session) => JSON.parse(JSON.stringify(windowSelect(2, manual, session)));
  assert.deepEqual(msg(false, id), { type: 'select', hwnd: 2, codexSession: id });
  assert.deepEqual(msg(true, id), { type: 'select', hwnd: 2, unlock: true });
  assert.deepEqual(msg(false), { type: 'select', hwnd: 2 });
  assert.deepEqual(msg(false, 'local_1'), { type: 'select', hwnd: 2 });
});

test('Codex 新建提示当前窗口可能切换，Claude 新建仍提示另开窗口', () => {
  assert.match(newSessionText({ key: 'codex:new' }), /当前窗口/);
  assert.match(newSessionText({ key: 'codex:project:abc' }), /当前窗口/);
  assert.match(newSessionText({ key: 'local' }), /新会话窗口/);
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

test('Claude 会话每行带托管按钮和标记，Codex 会话不带；点会话照常打开', () => {
  const box = element();
  const calls = [];
  const list = createList({ box, load: () => null, onOpen: (s) => calls.push(['open', s.id]), onManage: (s) => calls.push(['manage', s.id]) });
  const groups = [
    { key: 'a', name: '项目一', sessions: [{ id: 's1', title: '甲', managed: 'self' }, { id: 's2', title: '乙' }] },
    { key: 'codex:p', name: 'Codex · 项目二', sessions: [{ id: 's3', title: '丙' }] },
  ];
  list.render({ hostId: 'a', groups });
  const [, one, two] = box.children[1].children;
  assert.deepEqual(one.children[0].children.map((c) => c.text), ['甲', '托管', '']);
  assert.deepEqual(two.children[0].children.map((c) => c.text), ['乙', '']);
  assert.equal(one.children[1]['aria-label'], '「甲」关掉托管');
  assert.equal(two.children[1]['aria-label'], '「乙」托管');
  one.children[0].click();
  two.children[1].click();
  assert.deepEqual(calls, [['open', 's1'], ['manage', 's2']]);
  box.children[0].children[1].click();
  assert.deepEqual(box.children[1].children[1].children.map((c) => c.text), ['丙', '']);
});

test('托管确认框：没托管的问要不要开；关的时候写明关到谁', () => {
  const on = managedPrompt({ title: '甲' });
  assert.equal(on.on, true);
  assert.match(on.title, /让「甲」进入托管/);
  assert.match(on.text, /10 分钟.*推荐的第一项.*自己判断.*启动子会话的请求过 10 分钟.*跑命令、控制电脑、批准计划仍然等你/);
  const self = managedPrompt({ title: '甲', managed: 'self' });
  assert.equal(self.on, false);
  assert.match(self.text, /子会话也一起关掉/);
  assert.match(managedPrompt({ title: '乙', managed: 'parent', managedBy: '甲' }).text, /只关它和它自己的子会话，「甲」照样托管/);
  assert.match(managedPrompt({ title: '乙', managed: 'parent' }).text, /只关它和它自己的子会话，它的父会话照样托管/);
});

test('审批卡片：托管的时间和做法整理出来，格式不对的当没有', () => {
  const w = {};
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../../web/approvals.js'), 'utf8'), { window: w, document: { createElement: element } });
  const { normalize, autoText } = w.RcApprovals;
  const at = new Date(2026, 11, 24, 9, 5).getTime();
  assert.equal(autoText(normalize({ id: 'x', auto: { at, text: '自动选「甲（推荐）」' } }).auto), '托管中：到 09:05 没人处理就自动选「甲（推荐）」');
  for (const auto of [undefined, null, 5, {}, { at: 'x', text: 'y' }, { at }]) assert.equal(normalize({ id: 'x', auto }).auto, null);
});
