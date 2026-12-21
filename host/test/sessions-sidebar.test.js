'use strict';
/**
 * 手机新建的会话窗口收侧边栏（2026-12-20，sessions/index.js 的 collapseSidebar、afterArrange）：
 * 新会话窗口的侧边栏跟着窗口宽度自己展开收起，收着的时候"收起"记不住。所以刚开出来时收一次，那时收着的记进名单，
 * 之后平铺重排完（afterArrange）看名单里宽到会展开的窗口，展开着就收一次。这里用假的窗口（宽度、缩放）和假的界面自动化测。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSessions } = require('../sessions');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b64 = (s) => Buffer.from(String(s), 'utf8').toString('base64');

function fakeDataDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-sidebar-'));
  fs.mkdirSync(path.join(dir, 'claude-code-sessions', 'acct', 'org'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'session-popouts.json'), JSON.stringify({ version: 1, accountUuid: 'acct', popouts: [] }));
  fs.writeFileSync(
    path.join(dir, 'ccd-session-presets.json'),
    JSON.stringify({ byAccount: { acct: { presets: [{ id: 'e1', name: 'GolfDuel', target: { cwd: 'F:\\golf', kind: 'local' } }] } } })
  );
  return dir;
}

/**
 * 屏幕上先只有主窗口（句柄 1）；每次 newwin 冒出一个"新会话"窗口（句柄 9、10、11……），宽 654、缩放 100%（窄，侧边栏收着）。
 * side 是 sidebar 动作每次回什么：函数（参数是句柄）或固定的对象；不给时回 { ok: true, already: true }。
 * pickenv 可以换成一个函数（比如等测试放行），newenv 回 newenv
 */
function setup({ side, pickenv, newenv } = {}) {
  const windows = new Map([[1, { hwnd: 1, title: 'Claude', width: 1920, dpi: 96 }]]);
  const logs = [];
  const calls = [];
  let next = 9;
  let locked = false;
  const dir = fakeDataDir();
  const view = (w) => ({ hwnd: w.hwnd, title: w.title, className: 'Chrome_WidgetWin_1', minimized: !!w.minimized, width: w.width, height: 1000, rect: [0, 0, w.width, 1000] });
  const sessions = createSessions({
    log: (m) => logs.push(m),
    win32: {
      enumTargetWindows: () => [...windows.values()].filter((w) => !w.hidden).map(view),
      isTargetWindow: (h) => windows.has(h) && !windows.get(h).hidden,
      isLocked: () => locked,
      postClose: (h) => {
        if (windows.has(h)) windows.get(h).hidden = true;
        return true;
      },
      windowDpi: (h) => (windows.has(h) ? windows.get(h).dpi : 96),
    },
    targets: ['claude.exe'],
    openUrl: async () => {},
    findDataDir: () => dir,
    sidebarDelays: { afterArrange: 10, busyRetry: 15, lockedRetry: 20 },
    runUi: async (action, args) => {
      calls.push({ action, hwnd: args.Hwnd });
      if (action === 'newwin') {
        const h = next++;
        windows.set(h, { hwnd: h, title: '新会话', width: 654, dpi: 96 });
        return { ok: true, via: 'new-window' };
      }
      if (action === 'pickenv') return pickenv ? pickenv(args) : { ok: true, how: 'select', scope: 'menu' };
      if (action === 'newenv') return newenv || { ok: true, trusted: false };
      if (action === 'sidebar') {
        if (typeof side === 'function') return side(args.Hwnd);
        return side || { ok: true, already: true };
      }
      return { ok: true };
    },
  });
  return {
    sessions,
    logs,
    windows,
    sideCalls: () => calls.filter((c) => c.action === 'sidebar').map((c) => c.hwnd),
    setLocked: (v) => (locked = v),
    widen: (h, width, dpi = 96) => Object.assign(windows.get(h), { width, dpi }),
  };
}

test('刚开出来时收着（窄位置）：记进名单；被平铺挪到宽的位置、展开了，重排完收一次，之后不再管', async () => {
  let expanded = false;
  const t = setup({ side: () => (expanded ? { ok: true, collapsed: true, how: 'collapse', ms: 80 } : { ok: true, already: true }) });
  const r = await t.sessions.create('e1');
  assert.equal(r.ok, true);
  assert.deepEqual(t.sideCalls(), [9], '刚开出来时看了一次');
  assert.deepEqual(t.sessions.sidebarWatching, [9]);
  await sleep(100);
  // 还窄（654 像素、100%）：补看的那一次和重排完都不跑界面自动化
  t.sessions.afterArrange();
  await sleep(100);
  assert.deepEqual(t.sideCalls(), [9]);
  // 平铺把它挪到 1 号屏：1296 物理像素、150% 缩放 = 864 CSS 像素，Claude 把侧边栏展开了
  t.widen(9, 1296, 144);
  expanded = true;
  t.sessions.afterArrange();
  await sleep(100);
  assert.deepEqual(t.sideCalls(), [9, 9]);
  assert.deepEqual(t.sessions.sidebarWatching, []);
  assert.ok(t.logs.includes('手机新建的会话窗口（9）被挪到宽的位置以后侧边栏展开了，收起来了'), t.logs.join('\n'));
  // 收过了：之后再重排不管（用户自己展开也不管）
  t.sessions.afterArrange();
  await sleep(100);
  assert.deepEqual(t.sideCalls(), [9, 9]);
});

test('刚开出来时就宽、展开着：当场收起，不进名单', async () => {
  const t = setup({ side: { ok: true, collapsed: true, how: 'collapse' } });
  await t.sessions.create('e1');
  assert.deepEqual(t.sessions.sidebarWatching, []);
  assert.ok(t.logs.includes('新会话窗口（9）的侧边栏展开着，收起来了'));
  t.widen(9, 1296, 144);
  t.sessions.afterArrange();
  await sleep(100);
  assert.deepEqual(t.sideCalls(), [9]);
});

test('宽度按 CSS 像素算：物理宽度除以缩放；不够宽、最小化的不看，但留在名单里', async () => {
  const t = setup();
  await t.sessions.create('e1');
  // 900 物理像素、150% = 600 CSS 像素：不看
  t.widen(9, 900, 144);
  t.sessions.afterArrange();
  await sleep(100);
  assert.deepEqual(t.sideCalls(), [9]);
  // 最小化了：不看
  t.widen(9, 1500, 96);
  t.windows.get(9).minimized = true;
  t.sessions.afterArrange();
  await sleep(100);
  assert.deepEqual(t.sideCalls(), [9]);
  assert.deepEqual(t.sessions.sidebarWatching, [9]);
  // 还原了、宽：看（这次还是收着：留在名单里）
  t.windows.get(9).minimized = false;
  t.sessions.afterArrange();
  await sleep(100);
  assert.deepEqual(t.sideCalls(), [9, 9]);
  assert.deepEqual(t.sessions.sidebarWatching, [9]);
});

test('窗口关了、藏了（Claude 留着复用）：从名单里去掉，不再看', async () => {
  const t = setup();
  await t.sessions.create('e1');
  assert.deepEqual(t.sessions.sidebarWatching, [9]);
  t.windows.get(9).hidden = true;
  t.sessions.afterArrange();
  await sleep(100);
  assert.deepEqual(t.sessions.sidebarWatching, []);
  // 又被拿出来用（比如打开了别的会话）、变宽：不管
  t.windows.get(9).hidden = false;
  t.widen(9, 1500);
  t.sessions.afterArrange();
  await sleep(100);
  assert.deepEqual(t.sideCalls(), [9]);
});

test('手机上关掉窗口（closeWindow）：从名单里去掉', async () => {
  const t = setup();
  await t.sessions.create('e1');
  assert.equal((await t.sessions.closeWindow(9)).ok, true);
  assert.deepEqual(t.sessions.sidebarWatching, []);
});

test('正在新建、打开会话时排到后面，不和它抢；做完再看', async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  let picks = 0;
  const t = setup({
    pickenv: async () => {
      picks += 1;
      if (picks === 2) await gate; // 第二次新建卡在选环境上
      return { ok: true, how: 'select', scope: 'menu' };
    },
  });
  await t.sessions.create('e1'); // 窗口 9，收着，进名单
  t.widen(9, 1500);
  const second = t.sessions.create('e1'); // 窗口 10，正在选环境
  await sleep(20);
  assert.equal(t.sessions.busy, true);
  t.sessions.afterArrange();
  await sleep(150);
  assert.deepEqual(t.sideCalls(), [9], '新建没做完：不去看窗口 9');
  release();
  assert.equal((await second).ok, true);
  await sleep(150);
  // 新建做完：窗口 10 刚开出来时那一次，和排到后面的窗口 9
  assert.deepEqual(t.sideCalls().sort(), [10, 9, 9].sort());
});

test('不占 busy：看侧边栏的时候手机上新建会话照常做，不回 busy', async () => {
  let slow;
  const t = setup({
    side: (h) =>
      h === 9 && t && t.sessions.sidebarWatching.includes(9) && slow
        ? new Promise((r) => setTimeout(() => r({ ok: true, already: true }), 60))
        : { ok: true, already: true },
  });
  await t.sessions.create('e1');
  t.widen(9, 1500);
  slow = true;
  t.sessions.afterArrange();
  await sleep(25); // 正在看窗口 9（要 60 毫秒）
  const r = await t.sessions.create('e1');
  assert.equal(r.ok, true, JSON.stringify(r));
});

test('锁着屏时不做，过一会儿再看；解锁后照常收', async () => {
  const t = setup({ side: (h) => (t.windows.get(h).width > 1000 ? { ok: true, collapsed: true } : { ok: true, already: true }) });
  await t.sessions.create('e1');
  t.setLocked(true);
  t.widen(9, 1500);
  t.sessions.afterArrange();
  await sleep(100);
  assert.deepEqual(t.sideCalls(), [9]);
  t.setLocked(false);
  await sleep(150);
  assert.deepEqual(t.sideCalls(), [9, 9]);
  assert.deepEqual(t.sessions.sidebarWatching, []);
});

test('每个窗口最多失败 3 次（刚开出来时那次也算），之后不再管，记一行', async () => {
  const fail = { ok: false, code: 'ui-missing', step: 'sidebar-confirm', how: 'collapse', err: b64('boom') };
  const t = setup({ side: fail });
  await t.sessions.create('e1');
  assert.ok(t.logs.includes('新会话窗口（9）的侧边栏没能收起来: ui-missing sidebar-confirm；出错：boom'), t.logs.join('\n'));
  t.widen(9, 1500);
  for (let i = 0; i < 4; i++) {
    t.sessions.afterArrange();
    await sleep(100);
  }
  assert.deepEqual(t.sideCalls(), [9, 9, 9]);
  assert.deepEqual(t.sessions.sidebarWatching, []);
  const giveUp = t.logs.filter((m) => m.includes('不再管'));
  assert.deepEqual(giveUp, ['手机新建的会话窗口（9）的侧边栏 3 次都没能收起来，不再管: ui-missing sidebar-confirm；出错：boom']);
});

test('macOS（mac-ui.js 回 bad-args）：不进名单，什么也不记', async () => {
  const t = setup({ side: { ok: false, code: 'bad-args' } });
  await t.sessions.create('e1');
  assert.deepEqual(t.sessions.sidebarWatching, []);
  assert.ok(!t.logs.some((m) => m.includes('侧边栏')), t.logs.join('\n'));
});

test('新建环境的窗口也收；框还开着（等用户点"信任工作区"）时先不动，只进名单，等重排完再看', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-sidebar-env-'));
  const a = setup({ side: { ok: true, collapsed: true } });
  assert.equal((await a.sessions.createEnv(folder, '新环境A')).ok, true);
  assert.deepEqual(a.sideCalls(), [9]);
  assert.deepEqual(a.sessions.sidebarWatching, []);

  const b = setup({ newenv: { ok: true, trustPending: true } });
  assert.equal((await b.sessions.createEnv(folder, '新环境B')).trustPending, true);
  assert.deepEqual(b.sideCalls(), [], '框开着：现在不动');
  assert.deepEqual(b.sessions.sidebarWatching, [9]);
  await sleep(100);
  assert.deepEqual(b.sideCalls(), [], '也不自己补看，等重排');
  b.widen(9, 1500);
  b.sessions.afterArrange();
  await sleep(100);
  assert.deepEqual(b.sideCalls(), [9]);
});

test('名单里没有窗口时，重排完什么也不做', async () => {
  const t = setup();
  t.sessions.afterArrange();
  await sleep(100);
  assert.deepEqual(t.sideCalls(), []);
});
