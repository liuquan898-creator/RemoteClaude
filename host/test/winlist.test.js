'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { reply, windowEntry } = require('../winlist');

test('已打开按窗口来源区分同名会话，首次回复和补图都保留来源与关闭权限', async () => {
  const wins = [{ hwnd: 10, title: 'Codex' }, { hwnd: 11, title: 'Codex', codex: true }];
  const sent = [];
  await reply({ type: 'list', from: 'viewer', thumbs: 'later' }, async (opts) => {
    const thumbs = opts?.thumbs === false ? new Map() : new Map([[10, 'a'], [11, 'b']]);
    return wins.map((w) => windowEntry(w, thumbs, () => true));
  }, (message) => sent.push(message));
  assert.deepEqual(sent.map((msg) => msg.list.map((w) => [w.hwnd, w.codex, w.closable, w.thumb])), [
    [[10, false, true, null], [11, true, false, null]],
    [[10, false, true, 'a'], [11, true, false, 'b']],
  ]);
});

test('Codex 普通和最小化窗口都按被控端复核结果显示按钮，不套用 Claude 的标题规则', () => {
  const base = { hwnd: 11, title: 'Codex · 项目', codex: true, minimized: false };
  for (const [extra, allowed] of [
    [{ closable: true }, true], [{ closable: false }, false], [{}, false],
    [{ closable: 'true' }, false], [{ closable: true, minimized: true }, true],
    [{ closable: false, minimized: true }, false],
  ]) {
    const row = windowEntry({ ...base, ...extra }, new Map(), () => assert.fail('不应按 Claude 窗口判断'));
    assert.equal(row.closable, allowed);
    assert.equal(row.title, base.title);
    assert.equal(row.codex, true);
  }
  assert.equal(windowEntry({ ...base, codex: false, closable: true }, new Map(), () => false).closable, false);
});

test('补图时按新列表显示 Codex 关闭按钮，最小化后核对通过的窗口仍可关，失效窗口不沿用旧标记', async () => {
  const sent = [];
  await reply({ type: 'list', from: 'v', thumbs: 'later' }, async (opts) => {
    const pending = opts?.thumbs === false;
    return [11, 12, 13].map((hwnd) => windowEntry({
      hwnd, title: 'Codex · 项目', codex: true, minimized: hwnd === 11 && !pending,
      closable: pending || hwnd !== 12,
    }, pending ? new Map() : new Map([[13, 'thumb']]), () => true));
  }, (msg) => sent.push(msg));
  assert.deepEqual(sent.map((msg) => [msg.thumbs, ...msg.list.map((w) => w.closable)]), [
    ['pending', true, true, true], ['done', true, false, true],
  ]);
  assert.equal(sent[1].list[2].thumb, 'thumb');
});

/** 假的主进程窗口列表：不要缩略图时马上回，要缩略图时等测试放行（模拟截图要花的时间） */
function fakeLister() {
  const calls = [];
  let release;
  const captured = new Promise((resolve) => (release = resolve));
  const listWindows = async (opts) => {
    calls.push(opts);
    if (opts && opts.thumbs === false) return [{ hwnd: 1, title: 'a', thumb: null }];
    await captured;
    return [{ hwnd: 1, title: 'a', thumb: 'data:image/jpeg;base64,AAAA' }];
  };
  return { calls, listWindows, release };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('旧版控制端的 list：只回一份带缩略图的列表', async () => {
  const { calls, listWindows, release } = fakeLister();
  const sent = [];
  const done = reply({ type: 'list', from: 'v1' }, listWindows, (m) => sent.push(m));
  await tick();
  assert.deepEqual(sent, []); // 截图没完，什么都还没发
  release();
  await done;
  assert.deepEqual(calls, [undefined]);
  assert.deepEqual(sent, [{ type: 'windows', to: 'v1', list: [{ hwnd: 1, title: 'a', thumb: 'data:image/jpeg;base64,AAAA' }] }]);
});

test('缩略图可以后补：不等截图先回列表，截完再补一份', async () => {
  const { calls, listWindows, release } = fakeLister();
  const sent = [];
  const done = reply({ type: 'list', from: 'v2', thumbs: 'later' }, listWindows, (m) => sent.push(m));
  await tick();
  // 截图还卡着，不带图的列表已经发出去了
  assert.deepEqual(sent, [{ type: 'windows', to: 'v2', thumbs: 'pending', list: [{ hwnd: 1, title: 'a', thumb: null }] }]);
  release();
  await done;
  assert.deepEqual(calls, [{ thumbs: false }, undefined]);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1], { type: 'windows', to: 'v2', thumbs: 'done', list: [{ hwnd: 1, title: 'a', thumb: 'data:image/jpeg;base64,AAAA' }] });
});

test('thumbs 是别的值时按旧版处理', async () => {
  const { listWindows, release } = fakeLister();
  const sent = [];
  release();
  await reply({ type: 'list', from: 'v3', thumbs: true }, listWindows, (m) => sent.push(m));
  assert.equal(sent.length, 1);
  assert.equal('thumbs' in sent[0], false);
});

test('要了显示器列表：每一份回复都带上 desktop 和 screens，缩略图跟着后补', async () => {
  const { listWindows, release } = fakeLister();
  const screenCalls = [];
  const listScreens = async (opts) => {
    screenCalls.push(opts);
    return { desktop: 'on', screens: [{ screen: 1, title: '屏幕 1', thumb: opts && opts.thumbs === false ? null : 'data:x' }] };
  };
  const sent = [];
  const done = reply({ type: 'list', from: 'v3', thumbs: 'later', screens: true }, listWindows, (m) => sent.push(m), listScreens);
  await tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].desktop, 'on');
  assert.equal(sent[0].screens[0].thumb, null);
  release();
  await done;
  assert.deepEqual(screenCalls, [{ thumbs: false }, undefined]);
  assert.equal(sent[1].thumbs, 'done');
  assert.equal(sent[1].screens[0].thumb, 'data:x');
});

test('没要显示器列表：不带 screens，也不去列', async () => {
  const { listWindows, release } = fakeLister();
  let called = false;
  const sent = [];
  release();
  await reply({ type: 'list', from: 'v4' }, listWindows, (m) => sent.push(m), async () => {
    called = true;
    return { desktop: 'on', screens: [] };
  });
  assert.equal(called, false);
  assert.equal('screens' in sent[0], false);
});
