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
const { createList, createOpenList, pickApp, appCounts, isCodexWindow, managedPrompt, newSessionText, windowSelect,
  showCloseButton, closeResultText } = window.RcSessions;
const claude = { hwnd: 1, codex: false, title: 'Codex · 讨论', closable: true };
const codex = { hwnd: 2, codex: true, title: 'Codex · 工单', closable: false };

function setup() {
  const box = element();
  const list = createOpenList({ box, drawCards: (rows) => box.append(...rows) });
  return {
    render: (codex, windows, options) => list.render({ hostId: 'a', codex, windows, ...options }),
    get cards() { return box.children; },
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

test('停在哪个应用：选过的不改，没选过看正在看的窗口、第一个窗口，没开窗口时看是不是只有 Codex 会话', () => {
  assert.equal(pickApp({}), null);
  assert.equal(pickApp({ windows: [codex, claude] }), true);
  assert.equal(pickApp({ windows: [claude, codex] }), false);
  assert.equal(pickApp({ windows: [claude, codex], currentHwnd: 2 }), true);
  assert.equal(pickApp({ windows: [claude, codex], currentHwnd: 99 }), false);
  // 选过的：窗口关了、换了先后都不动
  assert.equal(pickApp({ codex: false, windows: [codex] }), false);
  assert.equal(pickApp({ codex: true, windows: [claude], groups: [{ key: 'a' }] }), true);
  assert.equal(pickApp({ groups: [{ key: 'codex:p' }] }), true);
  assert.equal(pickApp({ groups: [{ key: 'a' }, { key: 'codex:p' }] }), null);
  assert.equal(pickApp({ groups: [] }), null);
});

test('页签上的个数只算选中的应用，会话目录没读过时是 0', () => {
  const groups = [
    { key: 'a', sessions: [{}, {}] },
    { key: 'b' },
    { key: 'codex:p', sessions: [{}] },
  ];
  const plain = (v) => JSON.parse(JSON.stringify(v));
  assert.deepEqual(plain(appCounts(false, [claude, codex, claude], groups)), { open: 2, all: 2 });
  assert.deepEqual(plain(appCounts(true, [claude, codex, claude], groups)), { open: 1, all: 1 });
  assert.deepEqual(plain(appCounts(true, [], null)), { open: 0, all: 0 });
});

test('已打开只列选中的应用，没有时说明是哪个应用没有，电脑不在线时先说不在线', () => {
  const ui = setup();
  ui.render(false, [], { emptyHint: '这台电脑不在线' });
  assert.equal(ui.cards[0].text, '这台电脑不在线');
  ui.render(false, [codex]);
  assert.match(ui.cards[0].text, /Claude Code/);
  ui.render(true, [claude]);
  assert.match(ui.cards[0].text, /Codex/);
  const updated = { ...claude, thumb: 'data:image/jpeg;base64,x' };
  ui.render(false, [codex, updated]);
  assert.deepEqual(ui.cards, [updated]);
});

test('两个应用各记各的滚动位置，刷新不动，换电脑从头开始', () => {
  const ui = setup();
  ui.render(true, [claude, codex]);
  ui.box.scrollTop = 57;
  ui.render(true, [claude, codex]);
  assert.equal(ui.box.scrollTop, 57);
  ui.render(false, [claude, codex]);
  assert.equal(ui.box.scrollTop, 0);
  ui.box.scrollTop = 20;
  ui.render(true, [claude, codex]);
  assert.equal(ui.box.scrollTop, 57);
  ui.render(false, [claude, codex]);
  assert.equal(ui.box.scrollTop, 20);
  ui.render(false, [claude, codex], { hostId: 'b' });
  assert.equal(ui.box.scrollTop, 0);
  ui.render(true, [claude, codex], { hostId: 'b' });
  assert.equal(ui.box.scrollTop, 0);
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

test('等待打开、首个 offer 和协商期间不让迟到列表重选，失败或掉线可恢复', () => {
  const auto = (state) => window.RcSessions.canAutoSelect({ selectAt: 0, now: 95000, ...state });
  assert.equal(auto({ opening: { req: 's1' } }), false);
  assert.equal(auto({ selectAt: 80000 }), false);
  assert.equal(auto({ pc: { connectionState: 'connecting' } }), false);
  assert.equal(auto({ pc: { connectionState: 'connected' } }), false);
  assert.equal(auto({ thumbs: 'done' }), false);
  assert.equal(auto({ selectAt: 65000 }), true);
  assert.equal(auto({ opening: null, selectAt: 0, pc: null }), true);
});

test('新建与历史聊天只跟随对应的源窗口，独立窗口重连仍携带聊天编号', () => {
  const { followsCodex } = window.RcSessions;
  const id = 'codex:01949b23-8fff-7f6b-96af-360f22e9cd44';
  const selected = { type: 'selected', previousHwnd: 2, hwnd: 3, codex: true, codexSession: id };
  assert.equal(followsCodex(selected, codex, 2, null), true);
  assert.equal(followsCodex(selected, codex, 2, id), true);
  assert.equal(followsCodex(selected, codex, 2, 'codex:other'), false);
  assert.equal(followsCodex(selected, codex, 1, null), false);
  assert.equal(followsCodex(selected, claude, 2, null), false);
  for (const patch of [{ codex: false }, { hwnd: 2 }, { screen: 1 }, { previousHwnd: 1 },
    { previousHwnd: undefined }, { codexSession: 'codex:new' }, { codexSession: true }]) {
    assert.equal(followsCodex({ ...selected, ...patch }, codex, 2, null), false);
  }
  const reconnect = windowSelect(selected.hwnd, false, selected.codexSession);
  assert.equal(reconnect.hwnd, 3);
  assert.equal(reconnect.codexSession, id);
});

test('Codex 新建提示当前窗口可能切换，Claude 新建仍提示另开窗口', () => {
  assert.match(newSessionText({ key: 'codex:new' }), /当前窗口/);
  assert.match(newSessionText({ key: 'codex:project:abc' }), /当前窗口/);
  assert.match(newSessionText({ key: 'local' }), /新会话窗口/);
});

test('全部会话只列选中的应用，按项目显示和按原始会话打开', () => {
  const box = element();
  let opened;
  const list = createList({ box, load: () => null, onOpen: (s) => { opened = s; } });
  const session = { title: '待办' };
  const groups = [
    { key: 'a', name: '项目一', sessions: [{}, {}] },
    { key: 'codex:p', name: 'Codex · 项目二', sessions: [session] },
  ];
  list.render({ hostId: 'a', codex: false, groups });
  assert.equal(box.children.length, 1);
  assert.equal(box.children[0].children[0].children[1].children[0].text, '项目一');
  list.render({ hostId: 'a', codex: true, groups });
  assert.equal(box.children.length, 1);
  assert.equal(box.children[0].children[0].children[1].children[0].text, '项目二');
  box.children[0].children[1].click();
  assert.equal(opened, session);
  // 选中的应用没有会话：说明是哪个
  list.render({ hostId: 'a', codex: true, groups: groups.slice(0, 1) });
  assert.match(box.children[0].text, /没有 Codex 的会话/);
  list.render({ hostId: 'a', codex: false, groups: groups.slice(1) });
  assert.match(box.children[0].text, /Claude 桌面端里还没有会话/);
});

test('Claude 会话每行带托管按钮和标记，Codex 会话不带；点会话照常打开', () => {
  const box = element();
  const calls = [];
  const list = createList({ box, load: () => null, onOpen: (s) => calls.push(['open', s.id]), onManage: (s) => calls.push(['manage', s.id]) });
  const groups = [
    { key: 'a', name: '项目一', sessions: [{ id: 's1', title: '甲', managed: 'self' }, { id: 's2', title: '乙' }] },
    { key: 'codex:p', name: 'Codex · 项目二', sessions: [{ id: 's3', title: '丙' }] },
  ];
  list.render({ hostId: 'a', codex: false, groups });
  const [, one, two] = box.children[0].children;
  assert.deepEqual(one.children[0].children.map((c) => c.text), ['甲', '托管', '']);
  assert.deepEqual(two.children[0].children.map((c) => c.text), ['乙', '']);
  assert.equal(one.children[1]['aria-label'], '「甲」关掉托管');
  assert.equal(two.children[1]['aria-label'], '「乙」托管');
  one.children[0].click();
  two.children[1].click();
  assert.deepEqual(calls, [['open', 's1'], ['manage', 's2']]);
  list.render({ hostId: 'a', codex: true, groups });
  assert.deepEqual(box.children[0].children[1].children.map((c) => c.text), ['丙', '']);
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
