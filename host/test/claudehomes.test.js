'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { spawn } = require('child_process');
const { homesFrom, createClaudeHomes } = require('../claudehomes');

const W = path.win32;
const USER = 'C:\\Users\\u';
const REC = 'C:\\Users\\u\\.rec\\claude\\accounts\\org-1';
const all = () => true;

test('标准安装：配置目录是 ~\\.claude，数据目录从自带命令行的位置、辅助进程的参数里看出来', () => {
  const data = W.join(USER, 'AppData', 'Roaming', 'Claude');
  const r = homesFrom(
    [
      { exe: 'C:\\Program Files\\WindowsApps\\Claude_1\\app\\claude.exe', args: '"C:\\...\\claude.exe"', env: { USERPROFILE: USER } },
      { exe: 'C:\\Program Files\\WindowsApps\\Claude_1\\app\\claude.exe', args: `claude.exe --type=renderer --user-data-dir="${data}" --lang=zh`, env: {} },
      { exe: W.join(data, 'claude-code', '2.1.346', '11d3a543d98f', 'claude.exe'), args: 'claude.exe --output-format stream-json', env: { USERPROFILE: USER } },
    ],
    all
  );
  assert.deepEqual(r, { configDirs: [W.join(USER, '.claude')], dataDirs: [data] });
});

test('按账号分目录的启动器：用进程里的 CLAUDE_CONFIG_DIR，不是默认的 ~\\.claude', () => {
  const r = homesFrom(
    [
      { exe: W.join(USER, '.rec', 'claude-app', 'app', 'claude.exe'), args: `claude.exe --user-data-dir=${W.join(REC, 'app')}`, env: { USERPROFILE: USER, CLAUDE_CONFIG_DIR: W.join(REC, 'config') } },
      { exe: W.join(REC, 'app', 'claude-code', '2.1.345', 'a93061786b48', 'claude.exe'), args: 'claude.exe', env: { USERPROFILE: USER, CLAUDE_CONFIG_DIR: W.join(REC, 'config') } },
    ],
    all
  );
  assert.deepEqual(r, { configDirs: [W.join(REC, 'config')], dataDirs: [W.join(REC, 'app')] });
});

test('启动器换掉整个用户目录：配置目录是那个用户目录下的 .claude', () => {
  const r = homesFrom([{ exe: 'D:\\x\\claude.exe', args: '', env: { USERPROFILE: REC } }], all);
  assert.deepEqual(r.configDirs, [W.join(REC, '.claude')]);
});

test('几个 Claude 用不同的目录：都列出来；同一个目录大小写不同只算一个', () => {
  const r = homesFrom(
    [
      { exe: 'C:\\a\\claude.exe', args: '', env: { USERPROFILE: USER } },
      { exe: 'C:\\a\\claude.exe', args: '', env: { USERPROFILE: USER.toUpperCase() } },
      { exe: 'C:\\b\\claude.exe', args: '', env: { CLAUDE_CONFIG_DIR: 'D:\\two' } },
    ],
    all
  );
  assert.deepEqual(r.configDirs, [W.join(USER, '.claude'), 'D:\\two']);
});

test('不猜：辅助进程的环境变量不算，读不出来的、相对路径、不存在的目录都不要', () => {
  const r = homesFrom(
    [
      { exe: 'C:\\a\\claude.exe', args: 'claude.exe --type=gpu-process', env: { USERPROFILE: USER } },
      { exe: 'C:\\a\\claude.exe', args: '', env: {} },
      { exe: '', args: '', env: { CLAUDE_CONFIG_DIR: 'relative\\dir' } },
      { exe: 'C:\\a\\claude.exe', args: 'claude.exe --user-data-dir=D:\\gone2', env: { CLAUDE_CONFIG_DIR: 'D:\\gone' } },
    ],
    (d) => !d.startsWith('D:\\gone')
  );
  assert.deepEqual(r, { configDirs: [], dataDirs: [] });
});

test('结果留一会儿再重新读；列进程出错时当作没有，只记一次日志', () => {
  let at = 0;
  let calls = 0;
  let fail = false;
  const logs = [];
  const homes = createClaudeHomes({
    list: () => {
      calls++;
      if (fail) throw new Error('坏了');
      return [{ exe: 'C:\\a\\claude.exe', args: '', env: { USERPROFILE: USER } }];
    },
    isDir: all,
    now: () => at,
    log: (m) => logs.push(m),
  });
  assert.equal(homes.current().configDirs.length, 1);
  at = 5000;
  homes.current();
  assert.equal(calls, 1, '没过期不重新读');
  fail = true;
  for (at = 60000; at <= 180000; at += 60000) assert.deepEqual(homes.current(), { configDirs: [], dataDirs: [] });
  assert.equal(logs.length, 1, logs.join('\n'));
});

test('真的从别的进程里读：只带回要的那几个环境变量', { skip: process.platform === 'win32' ? false : '只有 Windows 版有' }, async (t) => {
  const { list } = require('../claudeprocs');
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)', '--', '--user-data-dir=D:\\数据 目录'], {
    env: { ...process.env, CLAUDE_CONFIG_DIR: 'C:\\测试 目录\\cfg', SECRET_TOKEN: 'x' },
    stdio: 'ignore',
  });
  t.after(() => child.kill());
  await new Promise((r) => setTimeout(r, 500));
  const me = list(path.basename(process.execPath)).find((p) => p.pid === child.pid);
  assert.ok(me, '列得到这个进程');
  assert.equal(me.exe.toLowerCase(), process.execPath.toLowerCase());
  assert.equal(me.env.CLAUDE_CONFIG_DIR, 'C:\\测试 目录\\cfg');
  assert.ok(me.env.USERPROFILE);
  assert.deepEqual(Object.keys(me.env).filter((k) => !['CLAUDE_CONFIG_DIR', 'USERPROFILE'].includes(k)), []);
  assert.ok(me.args.includes('--user-data-dir=D:\\数据 目录'), me.args);
});
