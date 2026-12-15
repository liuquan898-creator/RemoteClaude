'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const { createPluginAuto, RETRY_MS } = require('../pluginauto');

const DEFAULT = path.join(os.homedir(), '.claude');
const REC = path.join(os.homedir(), '.rec', 'accounts', 'org-1', 'config');
const REC2 = path.join(os.homedir(), '.rec', 'accounts', 'org-2', 'config');
const OK = { result: 'ok', version: '1.0.13', message: '手机审批插件装好了（1.0.13）' };

/**
 * 假的安装器：plugins 是 { 配置目录: 状态 }，没写的算 missing；install 成功就变成 current。
 * results 是 { 配置目录: install 返回什么 }。homes 是正在运行的 Claude 用的配置目录，可以中途改
 */
function setup({ homes = [], plugins = {}, results = {}, env = {} } = {}) {
  const f = { homes, at: 1000, installs: [], notices: [], cleared: 0, events: [], envs: [], logs: [], running: 0, overlap: false };
  const states = { ...plugins };
  const createInstaller = (e) => {
    f.envs.push(e);
    const dir = e.CLAUDE_CONFIG_DIR || DEFAULT;
    return {
      state: async () => {
        const s = states[dir] || 'missing';
        return typeof s === 'string' ? { state: s, installing: false } : { ...s, installing: false };
      },
      install: async () => {
        f.installs.push(dir);
        if (f.running++) f.overlap = true;
        await new Promise((r) => setImmediate(r));
        f.running--;
        const r = results[dir] || OK;
        if (r.result === 'ok') states[dir] = 'current';
        return r;
      },
    };
  };
  f.states = states;
  f.auto = createPluginAuto({
    homes: () => f.homes,
    createInstaller,
    env,
    deviceName: () => '打包机',
    notify: (key, n) => f.notices.push({ key, ...n }),
    clearNotice: () => f.cleared++,
    onProgress: (ev) => f.events.push(ev.phase),
    log: (m) => f.logs.push(m),
    now: () => f.at,
  });
  return f;
}

test('Claude 没在运行：查默认的配置目录，没装就装，环境变量原样', async () => {
  const f = setup({ env: { PATH: 'x' } });
  await f.auto.tick();
  assert.deepEqual(f.installs, [DEFAULT]);
  assert.deepEqual(f.envs, [{ PATH: 'x' }]);
  assert.deepEqual(f.events, ['start', 'done']);
  assert.deepEqual(f.notices, []);
});

test('标准安装：正在运行的 Claude 用的就是默认目录，也不另外设 CLAUDE_CONFIG_DIR', async () => {
  const f = setup({ homes: [DEFAULT], env: { PATH: 'x' } });
  await f.auto.tick();
  assert.deepEqual(f.installs, [DEFAULT]);
  assert.deepEqual(f.envs, [{ PATH: 'x' }]);
});

test('按账号分目录的启动器：装到 Claude 实际用的目录，默认目录装好了不算', async () => {
  const f = setup({ homes: [REC], plugins: { [DEFAULT]: 'current' }, env: { PATH: 'x' } });
  assert.equal((await f.auto.state()).state, 'missing', '窗口里显示实际在用的目录的状态');
  assert.equal((await f.auto.state()).configDir, REC);
  await f.auto.tick();
  assert.deepEqual(f.installs, [REC]);
  assert.deepEqual(f.envs, [{ PATH: 'x', CLAUDE_CONFIG_DIR: REC }]);
  assert.equal((await f.auto.state()).state, 'current');
});

test('旧版、文件不全也自动装；装好的、停用的不动', async () => {
  for (const state of ['outdated', 'damaged']) {
    const f = setup({ plugins: { [DEFAULT]: state } });
    await f.auto.tick();
    assert.deepEqual(f.installs, [DEFAULT], state);
  }
  const off = { installed: '1.0.13', enabled: false };
  for (const state of ['current', 'no-bundle', { state: 'disabled', ...off }, { state: 'no-node', ...off }, { state: 'no-cli', ...off }]) {
    const f = setup({ plugins: { [DEFAULT]: state } });
    await f.auto.tick();
    assert.deepEqual(f.installs, [], JSON.stringify(state));
    assert.deepEqual(f.notices, [], JSON.stringify(state));
    assert.deepEqual(f.events, []);
  }
});

test('换账号、冒出新目录：下一次检查时补装，一个一个装；查过的目录不再查', async () => {
  const f = setup({ homes: [REC] });
  await f.auto.tick();
  await f.auto.tick();
  assert.deepEqual(f.installs, [REC]);
  f.homes = [REC, REC2, DEFAULT];
  await Promise.all([f.auto.tick(), f.auto.tick()]);
  assert.deepEqual(f.installs, [REC, REC2, DEFAULT]);
  assert.equal(f.overlap, false, '插件都拷到同一个地方，不能同时装');
});

test('用户中途卸掉了：这次运行里不再装回去', async () => {
  const f = setup();
  await f.auto.tick();
  f.states[DEFAULT] = 'missing';
  f.at += RETRY_MS * 3;
  await f.auto.tick();
  assert.equal(f.installs.length, 1);
});

test('装不上：手机收到提醒，写明哪台电脑、什么原因；同样的原因不重复提醒，过半小时再试，装好了收回', async () => {
  const noNode = { result: 'no-node', message: '电脑上没有 Node.js' };
  const results = { [DEFAULT]: noNode };
  const f = setup({ homes: [DEFAULT], plugins: { [DEFAULT]: 'no-node' }, results });
  await f.auto.tick();
  assert.equal(f.notices.length, 1);
  assert.match(f.notices[0].text, /打包机/);
  assert.match(f.notices[0].text, /电脑上没有 Node\.js/);
  assert.deepEqual(f.events, [], '没有真的在装，窗口里不显示"正在安装"');
  f.at += 60000;
  await f.auto.tick();
  assert.equal(f.installs.length, 1, '没到时间不再试');
  f.at += RETRY_MS;
  await f.auto.tick();
  assert.equal(f.installs.length, 2);
  assert.equal(f.notices.length, 1, '原因没变，不重复提醒');
  // 装好了 Node.js
  delete results[DEFAULT];
  f.states[DEFAULT] = 'missing';
  f.at += RETRY_MS;
  await f.auto.tick();
  assert.equal(f.cleared, 1);
});

test('换了账号：没装上的目录不用了就收回提醒，再用到时马上重新查', async () => {
  const results = { [REC2]: { result: 'failed', message: '注册插件市场失败（退出码 1）' } };
  const f = setup({ homes: [REC2], results, plugins: { [REC]: 'current' } });
  await f.auto.tick();
  assert.equal(f.notices.length, 1);
  f.homes = [REC];
  await f.auto.tick();
  assert.equal(f.cleared, 1);
  f.homes = [REC2];
  await f.auto.tick();
  assert.equal(f.notices.length, 2);
});

test('Claude 关了又开：关着的时候不查、不提醒，也不收回', async () => {
  // 默认目录装不上：命令行只在 Claude 开着时从它的数据目录里找得到
  const noCli = { result: 'no-cli', message: '找不到 Claude Code 命令行' };
  const f = setup({ homes: [REC], plugins: { [DEFAULT]: 'no-cli' }, results: { [DEFAULT]: noCli } });
  await f.auto.tick();
  for (let i = 0; i < 3; i++) {
    for (const homes of [[], [REC]]) {
      f.homes = homes;
      f.at += RETRY_MS * 2;
      await f.auto.tick();
    }
  }
  assert.deepEqual(f.installs, [REC]);
  assert.deepEqual([f.notices.length, f.cleared], [0, 0]);
  f.homes = [];
  assert.equal((await f.auto.state()).state, 'current', '窗口里显示的还是上次看到的那个目录');

  const g = setup({ homes: [REC], results: { [REC]: { result: 'failed', message: '命令出错' } } });
  await g.auto.tick();
  g.homes = [];
  g.at += RETRY_MS * 2;
  await g.auto.tick();
  assert.deepEqual([g.installs.length, g.notices.length, g.cleared], [1, 1, 0]);
});

test('开机时 Claude 还没开，默认目录装不上：先不提醒；Claude 开了马上重新查，这时还不行才提醒', async () => {
  const noCli = { result: 'no-cli', message: '找不到 Claude Code 命令行' };
  const f = setup({ plugins: { [DEFAULT]: 'no-cli' }, results: { [DEFAULT]: noCli } });
  await f.auto.tick();
  assert.equal(f.notices.length, 0);
  f.homes = [REC];
  await f.auto.tick();
  assert.deepEqual([f.installs.at(-1), f.notices.length], [REC, 0]);

  const g = setup({ plugins: { [DEFAULT]: 'no-cli' }, results: { [DEFAULT]: noCli } });
  await g.auto.tick();
  g.homes = [DEFAULT];
  await g.auto.tick();
  assert.deepEqual([g.installs.length, g.notices.length], [2, 1]);
});

test('两个目录都因为同一个原因装不上：只提醒一次', async () => {
  const bad = { result: 'no-cli', message: '找不到 Claude Code 命令行' };
  const f = setup({ homes: [REC, REC2], plugins: { [REC]: 'no-cli', [REC2]: 'no-cli' }, results: { [REC]: bad, [REC2]: bad } });
  await f.auto.tick();
  assert.equal(f.notices.length, 1);
  assert.equal(f.notices[0].text.split('找不到 Claude Code 命令行').length, 2);
});

test('临时目录不装：那是别的工具临时隔离用的 Claude，不是用户在用的', async () => {
  const f = setup({ homes: [path.join(os.tmpdir(), 'eval-1', 'config')], plugins: { [DEFAULT]: 'current' } });
  await f.auto.tick();
  assert.deepEqual(f.installs, []);
});

test('窗口里点按钮：在用的目录里没装好的都装，停用的重新启用；失败的原因说出来，并撤掉或更新手机上的提醒', async () => {
  const f = setup({ homes: [REC, REC2], plugins: { [REC]: 'current', [REC2]: { state: 'disabled', installed: '1.0.13', enabled: false } } });
  assert.deepEqual(await f.auto.install(), OK);
  assert.deepEqual(f.installs, [REC2]);

  const bad = { result: 'failed', message: '安装插件失败（退出码 1）' };
  const results = { [REC]: bad };
  const g = setup({ homes: [REC, REC2], results });
  assert.deepEqual(await g.auto.install(), bad, '有一个没装上就算没装上');
  assert.deepEqual(g.installs, [REC, REC2], '前一个失败不影响后一个');
  assert.equal(g.notices.length, 1);
  delete results[REC];
  assert.equal((await g.auto.install()).result, 'ok');
  assert.equal(g.cleared, 1);
});

test('正在装时：状态是正在装，再点回 busy', async () => {
  const f = setup();
  const first = f.auto.install();
  assert.equal((await f.auto.install()).result, 'busy');
  assert.equal((await f.auto.state()).installing, true);
  await first;
  assert.equal((await f.auto.state()).installing, false);
});
