// 托管模式的文字（docs/09 第 12 节），和网页的 server/test/web-open-tabs.test.js 对应
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Managed } from '../entry/src/main/ets/logic/Managed.ts';

const entry = (more: object) => ({ id: 'local_1', title: '甲', at: 0, open: false, managed: '', managedBy: '', ...more });

test('确认框：没托管的问要不要开，写明哪些自动处理、哪些仍然等用户', () => {
  const p = Managed.prompt(entry({}));
  assert.equal(p.on, true);
  assert.equal(p.title, '让「甲」进入托管？');
  assert.match(p.text, /10 分钟.*推荐的第一项.*自己判断.*启动子会话的请求过 10 分钟.*跑命令、控制电脑、批准计划仍然等你/);
  assert.equal(Managed.prompt(entry({ title: '' })).title, '让「未命名会话」进入托管？');
});

test('确认框：关掉时说清楚关到谁', () => {
  const self = Managed.prompt(entry({ managed: 'self' }));
  assert.equal(self.on, false);
  assert.match(self.text, /子会话也一起关掉/);
  assert.match(Managed.prompt(entry({ managed: 'parent', managedBy: '乙' })).text, /只关它和它自己的子会话，「乙」照样托管/);
  assert.match(Managed.prompt(entry({ managed: 'parent' })).text, /只关它和它自己的子会话，它的父会话照样托管/);
});

test('回执的提示', () => {
  assert.equal(Managed.resultText(true, true, ''), '已开始托管');
  assert.equal(Managed.resultText(false, true, ''), '已关掉托管');
  assert.match(Managed.resultText(true, false, 'bad-op'), /版本太旧/);
  assert.match(Managed.resultText(true, false, 'not-found'), /找不到这个会话/);
  assert.match(Managed.resultText(true, false, null), /没有回应/);
  assert.equal(Managed.resultText(true, false, 'failed'), '没能改托管（failed）');
});

test('审批卡片上的一行：几点几分两位数；不会自动处理的不显示', () => {
  const at = new Date(2026, 11, 24, 9, 5).getTime();
  assert.equal(Managed.autoText({ at, text: '自动选「甲（推荐）」' }), '托管中：到 09:05 没人处理就自动选「甲（推荐）」');
  assert.equal(Managed.autoText(null), '');
});
