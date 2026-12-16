'use strict';
/**
 * macOS 平台层里不调系统接口的部分（docs/12）：键码映射、Claude 的目录、登录 shell 的 PATH、targets 整理。
 * 只 require 纯 JS 的文件（keys.js、claude.js），Windows 上也能跑；native.js 要 macOS 的系统库，不在这里测。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const keys = require('../platform/darwin/keys');
const claude = require('../platform/darwin/claude');

test('键名 → Mac 虚拟键码：命名键、字母数字符号；不认识的是 -1（键码 0 是字母 a，不能拿 0 当没有）', () => {
  assert.equal(keys.keyCode('a'), 0x00);
  assert.equal(keys.keyCode('A'), 0x00);
  assert.equal(keys.keyCode('v'), 0x09);
  assert.equal(keys.keyCode('0'), 0x1d);
  assert.equal(keys.keyCode('='), 0x18);
  assert.equal(keys.keyCode('-'), 0x1b);
  assert.equal(keys.keyCode('/'), 0x2c);
  assert.equal(keys.keyCode('Enter'), 0x24);
  assert.equal(keys.keyCode(' '), 0x31);
  assert.equal(keys.keyCode('Backspace'), 0x33);
  assert.equal(keys.keyCode('Delete'), 0x75);
  assert.equal(keys.keyCode('Escape'), 0x35);
  assert.equal(keys.keyCode('ArrowUp'), 0x7e);
  assert.equal(keys.keyCode('F12'), 0x6f);
  for (const k of ['Meta', 'ContextMenu', '', 'F13', 'é', null, undefined, 3]) assert.equal(keys.keyCode(k), -1, String(k));
  // 原型上的名字不能当成键
  assert.equal(keys.keyCode('toString'), -1);
  assert.equal(keys.keyCode('constructor'), -1);
});

test('修饰键：Ctrl → Command（手机上的全选、复制、粘贴、Ctrl+= 放大），Win 位 → Control，Alt → Option', () => {
  assert.equal(keys.modFlags(keys.MOD_CTRL), keys.FLAG_COMMAND);
  assert.equal(keys.modFlags(keys.MOD_SHIFT), keys.FLAG_SHIFT);
  assert.equal(keys.modFlags(keys.MOD_ALT), keys.FLAG_OPTION);
  assert.equal(keys.modFlags(keys.MOD_WIN), keys.FLAG_CONTROL);
  assert.equal(keys.modFlags(keys.MOD_CTRL | keys.MOD_SHIFT), keys.FLAG_COMMAND | keys.FLAG_SHIFT);
  assert.equal(keys.modFlags(0), 0);
  // 方向键带小键盘和 fn 标志，字母不带
  assert.notEqual(keys.keyFlags(keys.keyCode('ArrowLeft')), 0);
  assert.equal(keys.keyFlags(keys.keyCode('a')), 0);
});

test('charKey：往锁屏密码框里敲的字在美式键盘上是哪个键、要不要 Shift；打不出来的是 null', () => {
  assert.deepEqual(keys.charKey('a'), { code: 0x00, shift: false });
  assert.deepEqual(keys.charKey('A'), { code: 0x00, shift: true });
  assert.deepEqual(keys.charKey('7'), { code: 0x1a, shift: false });
  assert.deepEqual(keys.charKey('&'), { code: 0x1a, shift: true });
  assert.deepEqual(keys.charKey('@'), { code: 0x13, shift: true });
  assert.deepEqual(keys.charKey('?'), { code: 0x2c, shift: true });
  assert.deepEqual(keys.charKey('"'), { code: 0x27, shift: true });
  assert.deepEqual(keys.charKey('~'), { code: 0x32, shift: true });
  assert.deepEqual(keys.charKey(' '), { code: 0x31, shift: false });
  // 美式键盘上每个能打出来的可见字都有键
  for (let c = 0x21; c <= 0x7e; c++) assert.ok(keys.charKey(String.fromCharCode(c)), `0x${c.toString(16)}`);
  assert.equal(keys.charKey('中'), null);
  assert.equal(keys.charKey('é'), null);
  assert.equal(keys.charKey('ab'), null);
  assert.equal(keys.charKey(''), null);
  assert.equal(keys.charKey(undefined), null);
});

test('从 Claude 的启动参数里取 --user-data-dir：路径里有空格、后面还有别的参数', () => {
  assert.equal(claude.userDataDirOf('/A/Claude.app/Contents/MacOS/Claude --user-data-dir=/Users/x/app -AppleLanguages (en-US)'), '/Users/x/app');
  assert.equal(claude.userDataDirOf('/A/Claude.app/Contents/MacOS/Claude --a=1 --user-data-dir=/Users/x y/app data --b'), '/Users/x y/app data');
  assert.equal(claude.userDataDirOf('/A/Claude.app/Contents/MacOS/Claude --user-data-dir=/Users/x/app'), '/Users/x/app');
  assert.equal(claude.userDataDirOf('/A/Claude.app/Contents/MacOS/Claude'), '');
});

test('正在运行的 Claude 用的数据目录：只认 Claude 桌面端自己的命令行，目录要真的在', () => {
  const ps = () =>
    [
      '/Applications/Claude.app/Contents/MacOS/Claude --user-data-dir=/data/one -AppleLanguages (en-US)',
      '/Applications/Claude.app/Contents/Frameworks/Claude Helper.app/Contents/MacOS/Claude Helper --type=gpu --user-data-dir=/data/helper',
      'node -e "x /A/Claude.app/Contents/MacOS/Claude --user-data-dir=/data/fake"',
      '/Applications/Claude.app/Contents/MacOS/Claude --user-data-dir=/data/gone',
    ].join('\n');
  const dirs = claude.runningDataDirs({ ps, now: Date.now() + 10 ** 9, isDir: (d) => d !== '/data/gone' });
  assert.deepEqual(dirs, ['/data/one']);
});

test('可能的数据目录：先是正在运行的 Claude 用的，再是默认的；日志、自带命令行的位置', () => {
  const home = path.join(path.sep, 'Users', 'u');
  const dirs = claude.dataDirs({ home, running: () => ['/data/one'] });
  assert.deepEqual(dirs, ['/data/one', path.join(home, 'Library', 'Application Support', 'Claude')]);
  assert.deepEqual(claude.dataDirs({ home, running: () => [path.join(home, 'Library', 'Application Support', 'Claude')] }).length, 1);
  assert.deepEqual(claude.logDirs({ home }), [path.join(home, 'Library', 'Logs', 'Claude')]);
  assert.equal(claude.supportDir({ home }), path.join(home, 'Library', 'Application Support', 'RemoteClaude'));
  assert.deepEqual(claude.CLI_IN_HASH, ['claude.app', 'Contents', 'MacOS', 'claude']);
});

test('登录 shell 的 PATH：用用户的 shell，带标记的那一行才算（欢迎信息、nvm 的提示不算）', () => {
  const cmd = claude.loginShellCommand({ SHELL: '/bin/bash' });
  assert.equal(cmd.file, '/bin/bash');
  assert.equal(cmd.args[0], '-ilc');
  assert.equal(claude.loginShellCommand({ SHELL: 'bash' }).file, '/bin/zsh');
  assert.equal(claude.loginShellCommand({}).file, '/bin/zsh');
  const out = 'Last login: today\nnvm is not compatible\n__RC_PATH__/opt/homebrew/bin:/usr/bin\n';
  assert.equal(claude.parseLoginShellPath(out), '/opt/homebrew/bin:/usr/bin');
  assert.equal(claude.parseLoginShellPath('no mark here'), '');
  assert.equal(claude.parseLoginShellPath(''), '');
});

test('targets：claude.exe 换成 Claude 桌面端的 bundle id，其余转小写照用、不重复', () => {
  assert.deepEqual(claude.normalizeTargets(['claude.exe']), [claude.BUNDLE_ID]);
  assert.deepEqual(claude.normalizeTargets(['claude.exe', 'com.anthropic.claudefordesktop', 'com.apple.TextEdit']), [claude.BUNDLE_ID, 'com.apple.textedit']);
  assert.equal(claude.BUNDLE_ID, 'com.anthropic.claudefordesktop');
});

test('Claude Code 的配置目录：看 CLAUDE_CONFIG_DIR，没有就是 ~/.claude；总是报出来，插件装不上才提醒得到手机', () => {
  assert.deepEqual(claude.homes({ env: {}, home: '/Users/me' }), { configDirs: [path.join('/Users/me', '.claude')], dataDirs: [] });
  assert.deepEqual(claude.homes({ env: { CLAUDE_CONFIG_DIR: '/opt/cfg' }, home: '/Users/me' }).configDirs, ['/opt/cfg']);
});
