'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { isMainTitle } = require('../claudewindow');

test('Claude 主窗口的标题：旧版固定是 "Claude"，19.24975 起是"会话名 — Claude"', () => {
  assert.equal(isMainTitle('Claude'), true);
  assert.equal(isMainTitle('窗口排布问题修复 — Claude'), true);
});

test('会话窗口、附件窗口的标题不是主窗口', () => {
  for (const title of ['窗口排布问题修复', '新会话', 'Claude 平铺', '用 - Claude', 'Claude · 图表', '', undefined, null]) {
    assert.equal(isMainTitle(title), false, String(title));
  }
});
