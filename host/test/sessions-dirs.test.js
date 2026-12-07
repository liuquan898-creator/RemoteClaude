'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createDirs, normalize, parentOf, validName, MAX_DIRS } = require('../sessions/dirs');

/** 临时目录里搭一个小目录树：root\proj\{a, B, 10, 9, .git, $tmp}、root\proj\file.txt、root\home\{Desktop}、.claude.json */
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-dirs-'));
  const proj = path.join(root, 'proj');
  for (const d of ['a', 'B', '10', '9', '.git', '$tmp']) fs.mkdirSync(path.join(proj, d), { recursive: true });
  fs.writeFileSync(path.join(proj, 'file.txt'), 'x');
  const home = path.join(root, 'home');
  fs.mkdirSync(path.join(home, 'Desktop'), { recursive: true });
  const claudeJson = path.join(root, 'claude.json');
  return { root, proj, home, claudeJson, done: () => fs.rmSync(root, { recursive: true, force: true }) };
}

/** 测的是 Windows 才有的东西，Mac 上跳过 */
const winOnly = { skip: process.platform !== 'win32' && '只在 Windows 上跑：只认盘符路径，Mac 版的新建环境回 mac-unsupported（docs/12）' };

test('normalize 只认本地磁盘上的绝对路径', () => {
  assert.equal(normalize('f:\\SVNProjects\\'), 'F:\\SVNProjects');
  assert.equal(normalize('F:/SVNProjects/RemoteClaude'), 'F:\\SVNProjects\\RemoteClaude');
  assert.equal(normalize('F:\\a\\..\\b'), 'F:\\b');
  assert.equal(normalize('F:\\'), 'F:\\');
  assert.equal(normalize('F:'), null);
  assert.equal(normalize('\\\\server\\share'), null);
  assert.equal(normalize('relative\\dir'), null);
  assert.equal(normalize(''), null);
  assert.equal(normalize(123), null);
  assert.equal(normalize('F:\\a\0b'), null);
});

test('parentOf：盘符根目录的上一级是最上一层', () => {
  assert.equal(parentOf('F:\\SVNProjects\\RemoteClaude'), 'F:\\SVNProjects');
  assert.equal(parentOf('F:\\SVNProjects'), 'F:\\');
  assert.equal(parentOf('F:\\'), '');
});

test('validName 按 Windows 的规矩检查文件夹名', () => {
  assert.equal(validName('  新项目 '), '新项目');
  assert.equal(validName('GolfDuel-2'), 'GolfDuel-2');
  for (const bad of ['', '   ', '.', '..', 'a/b', 'a\\b', 'a:b', 'a*', 'a?', 'a"', 'a<b', 'a|b', 'x.', 'CON', 'nul.txt', 'COM1', 'x'.repeat(101), 5]) {
    assert.equal(validName(bad), null, String(bad));
  }
});

test('list 只列子文件夹，跳过文件和系统文件夹，按名字排（数字按大小，点开头的排最后）', winOnly, () => {
  const t = setup();
  try {
    const dirs = createDirs({ home: t.home, claudeJson: t.claudeJson });
    const r = dirs.list(t.proj);
    assert.equal(r.ok, true);
    assert.equal(r.path, normalize(t.proj));
    assert.equal(r.parent, normalize(t.root));
    assert.deepEqual(r.dirs, ['9', '10', 'a', 'B', '.git']);
    assert.equal(r.more, false);
    assert.equal(r.trusted, false);
    assert.deepEqual(r.envs, []);
  } finally {
    t.done();
  }
});

test('list 的错误：不存在、不是目录、路径不对', winOnly, () => {
  const t = setup();
  try {
    const dirs = createDirs({ home: t.home, claudeJson: t.claudeJson });
    assert.deepEqual(dirs.list(path.join(t.proj, 'nope')), { ok: false, code: 'not-found' });
    assert.deepEqual(dirs.list(path.join(t.proj, 'file.txt')), { ok: false, code: 'not-found' });
    assert.deepEqual(dirs.list('\\\\server\\share'), { ok: false, code: 'bad-request' });
  } finally {
    t.done();
  }
});

test('list 太多时截断并标出 more', winOnly, () => {
  const t = setup();
  try {
    const big = path.join(t.root, 'big');
    for (let i = 0; i < MAX_DIRS + 5; i++) fs.mkdirSync(path.join(big, 'd' + i), { recursive: true });
    const r = createDirs({ home: t.home, claudeJson: t.claudeJson }).list(big);
    assert.equal(r.dirs.length, MAX_DIRS);
    assert.equal(r.more, true);
  } finally {
    t.done();
  }
});

test('信任：读 .claude.json 的 hasTrustDialogAccepted，上级目录信任过也算', winOnly, () => {
  const t = setup();
  try {
    const dirs = createDirs({ home: t.home, claudeJson: t.claudeJson });
    assert.equal(dirs.isTrusted(t.proj), false, '没有配置文件');
    const fwd = (p) => p.replace(/\\/g, '/');
    fs.writeFileSync(t.claudeJson, JSON.stringify({ projects: { [fwd(t.proj)]: { hasTrustDialogAccepted: true }, [fwd(t.home)]: { hasTrustDialogAccepted: false } } }));
    assert.equal(dirs.isTrusted(t.proj), true, '正斜杠的写法');
    assert.equal(dirs.isTrusted(t.proj.toUpperCase()), true, '不分大小写');
    assert.equal(dirs.isTrusted(path.join(t.proj, 'a')), true, '上级目录信任过');
    assert.equal(dirs.isTrusted(t.home), false, '记着但没信任');
    assert.equal(dirs.isTrusted(t.root), false, '下级信任过不算');
    assert.equal(dirs.list(path.join(t.proj, 'a')).trusted, true);
    // 改了文件就重新读
    fs.writeFileSync(t.claudeJson, JSON.stringify({ projects: {} }) + '   ');
    assert.equal(dirs.isTrusted(t.proj), false);
    fs.writeFileSync(t.claudeJson, '{ 坏的');
    assert.equal(dirs.isTrusted(t.proj), false, '格式坏了当没信任');
  } finally {
    t.done();
  }
});

test('list 带上这个目录已经是哪些环境', winOnly, () => {
  const t = setup();
  try {
    const presets = () => [
      { name: 'Proj', folder: t.proj.toUpperCase() + '\\' },
      { name: 'Other', folder: t.home },
    ];
    const r = createDirs({ home: t.home, claudeJson: t.claudeJson, presets }).list(t.proj);
    assert.deepEqual(r.envs, ['Proj']);
  } finally {
    t.done();
  }
});

test('最上一层：常用位置（环境的上一级，按最近用过）、用户目录、桌面、磁盘', winOnly, () => {
  const t = setup();
  try {
    const presets = () => [
      { name: 'A', folder: path.join(t.proj, 'a'), lastUsedAt: 1 },
      { name: 'B', folder: path.join(t.proj, 'B'), lastUsedAt: 3 },
      { name: 'gone', folder: path.join(t.root, 'missing', 'x'), lastUsedAt: 9 },
      { name: 'bad', folder: '', lastUsedAt: 10 },
    ];
    const drive = normalize(t.root)[0];
    const r = createDirs({ home: t.home, claudeJson: t.claudeJson, presets, driveLetters: [drive] }).list('');
    assert.equal(r.ok, true);
    assert.equal(r.path, '');
    assert.equal(r.parent, null);
    assert.deepEqual(
      r.places.map((p) => [p.kind, p.label]),
      [
        ['recent', normalize(t.proj)],
        ['home', '用户目录'],
        ['home', '桌面'],
        ['drive', `${drive}:`],
      ],
    );
    assert.equal(r.places[1].path, normalize(t.home));
    assert.equal(r.places[3].path, `${drive}:\\`);
  } finally {
    t.done();
  }
});

test('list 带 files：连文件一起列（名字、大小、修改时间），跳过 desktop.ini，不带时没有 files', winOnly, () => {
  const t = setup();
  try {
    fs.writeFileSync(path.join(t.proj, 'b 报告.pdf'), 'hello');
    fs.writeFileSync(path.join(t.proj, '.env'), '');
    fs.writeFileSync(path.join(t.proj, 'desktop.ini'), '');
    const dirs = createDirs({ home: t.home, claudeJson: t.claudeJson });
    const r = dirs.list(t.proj, { files: true });
    assert.equal(r.ok, true);
    assert.deepEqual(r.dirs, ['9', '10', 'a', 'B', '.git'], '文件夹照旧');
    assert.deepEqual(r.files.map((f) => f.name), ['b 报告.pdf', 'file.txt', '.env']);
    assert.equal(r.files[0].size, 5);
    assert.equal(typeof r.files[0].mtime, 'number');
    assert.ok(Math.abs(r.files[0].mtime - Date.now()) < 60000);
    assert.equal(r.moreFiles, false);
    assert.equal(dirs.list(t.proj).files, undefined, '不带 files 时不列文件');
    assert.deepEqual(dirs.list('', { files: true }).files, []);
  } finally {
    t.done();
  }
});

test('list 带 files：最上一层的常用位置是环境的工作目录本身，用户文件夹里多一个"下载"', winOnly, () => {
  const t = setup();
  try {
    fs.mkdirSync(path.join(t.home, 'Downloads'));
    const presets = () => [
      { name: 'A 环境', folder: path.join(t.proj, 'a'), lastUsedAt: 1 },
      { name: 'B 环境', folder: path.join(t.proj, 'B'), lastUsedAt: 3 },
      { name: 'gone', folder: path.join(t.root, 'missing', 'x'), lastUsedAt: 9 },
    ];
    const drive = normalize(t.root)[0];
    const r = createDirs({ home: t.home, claudeJson: t.claudeJson, presets, driveLetters: [drive] }).list('', { files: true });
    assert.deepEqual(
      r.places.map((p) => [p.kind, p.label]),
      [
        ['env', 'B 环境'],
        ['env', 'A 环境'],
        ['home', '用户目录'],
        ['home', '桌面'],
        ['home', '下载'],
        ['drive', `${drive}:`],
      ],
    );
    assert.equal(r.places[0].path, normalize(path.join(t.proj, 'B')));
  } finally {
    t.done();
  }
});

test('mkdir 建空文件夹，名字不合法、已存在、上级不存在时报错', winOnly, () => {
  const t = setup();
  try {
    const dirs = createDirs({ home: t.home, claudeJson: t.claudeJson });
    const r = dirs.mkdir(t.proj, ' 新项目 ');
    assert.deepEqual(r, { ok: true, path: path.join(normalize(t.proj), '新项目') });
    assert.equal(fs.statSync(r.path).isDirectory(), true);
    assert.deepEqual(dirs.mkdir(t.proj, '新项目'), { ok: false, code: 'exists' });
    assert.deepEqual(dirs.mkdir(t.proj, 'a/b'), { ok: false, code: 'bad-name' });
    assert.deepEqual(dirs.mkdir(path.join(t.proj, 'nope'), 'x'), { ok: false, code: 'not-found' });
    assert.deepEqual(dirs.mkdir('relative', 'x'), { ok: false, code: 'bad-request' });
  } finally {
    t.done();
  }
});
