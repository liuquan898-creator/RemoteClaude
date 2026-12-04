// 对照 android/app/src/test/.../envs/NewEnvTest.kt。JSON 样例用 String.raw 写，反斜杠和 Kotlin 原始字符串里一样
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NewEnv } from '../entry/src/main/ets/logic/NewEnv';
import type { DirListing } from '../entry/src/main/ets/logic/NewEnv';

type Obj = Record<string, unknown>;

function obj(text: string): Obj {
  return JSON.parse(text) as Obj;
}

/** 解析 list-dirs 的回执，要求能解析 */
function listing(text: string): DirListing {
  const l = NewEnv.parseListing(obj(text));
  assert.ok(l !== null, `应当能解析：${text}`);
  return l;
}

test('最上一层：常用位置、用户文件夹、磁盘', () => {
  const l = listing(String.raw`{"type":"host-cmd-result","ok":true,"path":"","parent":null,"dirs":[],"places":[
    {"label":"F:\\SVNProjects","path":"F:\\SVNProjects","kind":"recent"},
    {"label":"用户目录","path":"C:\\Users\\me","kind":"home"},
    {"label":"C:","path":"C:\\","kind":"drive"},
    {"label":"缺路径"},
    {"path":"D:\\","kind":"drive"}]}`);
  assert.equal(NewEnv.isTop(l), true);
  assert.equal(l.parent, null);
  assert.deepEqual(l.places, [
    { label: 'F:\\SVNProjects', path: 'F:\\SVNProjects', kind: 'recent' },
    { label: '用户目录', path: 'C:\\Users\\me', kind: 'home' },
    { label: 'C:', path: 'C:\\', kind: 'drive' },
    { label: 'D:\\', path: 'D:\\', kind: 'drive' },
  ]);
});

test('某个目录下的子文件夹', () => {
  const l = listing(String.raw`{"ok":true,"path":"F:\\SVNProjects","parent":"F:\\","dirs":["GolfDuel","RemoteClaude",3],"more":true,"trusted":true,"envs":["RC"]}`);
  assert.equal(NewEnv.isTop(l), false);
  assert.equal(l.parent, 'F:\\');
  assert.deepEqual(l.dirs, ['GolfDuel', 'RemoteClaude']);
  assert.equal(l.more, true);
  assert.equal(l.trusted, true);
  assert.deepEqual(l.envs, ['RC']);
  // 盘符根目录：上一级是最上一层（空串）
  assert.equal(listing(String.raw`{"path":"F:\\","parent":""}`).parent, '');
  // 没写 parent 也当成上一级是最上一层，免得退不回去
  assert.equal(listing(String.raw`{"path":"F:\\x"}`).parent, '');
  assert.equal(NewEnv.parseListing(obj('{"ok":true}')), null);
});

test('新建环境的结果和进画面时的提示', () => {
  assert.deepEqual(
    NewEnv.parseResult(obj('{"ok":true,"hwnd":42,"title":"新会话","env":"新项目","envOk":true,"trustPending":false}')),
    { hwnd: 42, title: '新会话', env: '新项目', envOk: true, trustPending: false },
  );
  const pending = NewEnv.parseResult(obj('{"hwnd":7,"env":"x","envOk":false,"trustPending":true}'));
  assert.ok(pending !== null);
  assert.equal(NewEnv.doneText(pending), '环境「x」已建好，请在画面里点“信任工作区”');
  assert.equal(
    NewEnv.doneText({ ...pending, trustPending: false }),
    '没能自动建好环境，请在画面里接着弄（环境菜单 > 新建环境）',
  );
  assert.equal(NewEnv.doneText({ ...pending, envOk: true, trustPending: false }), null);
  assert.equal(NewEnv.parseResult(obj('{"ok":true,"title":"没有句柄"}')), null);
});

test('路径的拼接、最后一段、能不能建环境', () => {
  assert.equal(NewEnv.join('F:\\', 'SVNProjects'), 'F:\\SVNProjects');
  assert.equal(NewEnv.join('F:\\SVNProjects', 'RC'), 'F:\\SVNProjects\\RC');
  assert.equal(NewEnv.leafName('F:\\SVNProjects\\RC'), 'RC');
  assert.equal(NewEnv.leafName('F:\\'), 'F');
  assert.equal(NewEnv.canUse(''), false);
  assert.equal(NewEnv.canUse('F:\\'), false);
  assert.equal(NewEnv.canUse('F:\\a'), true);
});

test('文件夹名照 Windows 的规矩', () => {
  assert.equal(NewEnv.folderNameError('新项目'), null);
  assert.equal(NewEnv.folderNameError('  GolfDuel-2 '), null);
  assert.notEqual(NewEnv.folderNameError(''), null);
  assert.notEqual(NewEnv.folderNameError('   '), null);
  for (const bad of ['a/b', 'a\\b', 'a:b', 'a*', 'a?', 'a"', 'a<b', 'a|b', 'x.', ' x. ', '.', '..', 'CON', 'nul.txt', 'lpt1', 'x'.repeat(101)]) {
    assert.notEqual(NewEnv.folderNameError(bad), null, bad);
  }
});

test('环境名不能重名、不能太长', () => {
  assert.equal(NewEnv.envNameError('新项目', ['RemoteClaude']), null);
  assert.equal(NewEnv.envNameError(' remoteclaude ', ['RemoteClaude']), '已经有叫「remoteclaude」的环境了，换个名字');
  assert.notEqual(NewEnv.envNameError(''), null);
  assert.notEqual(NewEnv.envNameError('x'.repeat(61)), null);
  assert.notEqual(NewEnv.envNameError('a\tb'), null);
});

test('出错时的提示', () => {
  assert.ok(NewEnv.listErrorText('bad-op').includes(NewEnv.MIN_HOST_VERSION));
  assert.equal(NewEnv.listErrorText(null), '电脑没有回应');
  assert.equal(NewEnv.mkdirErrorText('exists'), '已经有同名的文件夹了');
  assert.equal(NewEnv.createErrorText('name-taken'), 'Claude 里已经有同名的环境了，换个名字');
  assert.equal(NewEnv.createErrorText('weird'), '没能新建环境（weird）');
});
