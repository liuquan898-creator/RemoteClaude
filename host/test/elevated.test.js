'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  createElevatedFront,
  NO_ELEVATED,
  ESCAPE_TIMEOUT_MS,
  RETRY_AFTER_MS,
  RESTORE_EACH_MS,
  RESTORE_TIMEOUT_MS,
} = require('../elevated');

const DESKTOP = 1;
const TASKMGR = 10;
const CLAUDE_A = 20;
const CLAUDE_B = 21;
const NOTEPAD = 30;
const VS_SETUP = 40; // 另一个管理员窗口，本来就最小化着

/**
 * 假桌面：windows 按前后顺序排（最前面的在第一个）。showDesktop 之后，资源管理器每过一次 sleep 最小化
 * 一个窗口（perStep 个），全部最小化完把前台交给桌面；stuck 时管理员窗口最小化不了、前台一直是它。
 * at 是屏幕上的点 -> 那里最上层的窗口。
 * 还原和真的一样是异步的：restoreDelay 毫秒后才还原出来（0 是当场；可以按窗口给）；hung 里的窗口卡住、一直不还原
 */
function fake({
  front = TASKMGR,
  stuck = false,
  shell = true,
  perStep = 1,
  at = {},
  service = undefined,
  restoreDelay = 0,
  hung = [],
} = {}) {
  const env = {
    t: 0,
    front,
    windows: [
      { hwnd: TASKMGR, above: true, iconic: false, title: '任务管理器', exe: 'taskmgr.exe' },
      { hwnd: CLAUDE_A, above: false, iconic: false, title: '会话 A', exe: 'claude.exe' },
      { hwnd: CLAUDE_B, above: false, iconic: false, title: '会话 B', exe: 'claude.exe' },
      { hwnd: NOTEPAD, above: false, iconic: false, title: '记事本', exe: 'notepad.exe' },
      { hwnd: VS_SETUP, above: true, iconic: true, title: 'Visual Studio Installer', exe: 'setup.exe' },
    ],
    at: { '100,100': CLAUDE_A, '200,200': TASKMGR, '300,300': NOTEPAD, ...at },
    toggles: 0,
    pending: [],
    restored: [],
    landed: [], // 真正还原出来的先后
    restoring: [], // 还原命令发了、还没还原出来的
    unlandedAtRestore: [], // 每发一条还原命令时，前面还有几个没还原出来
    restoreStartedAt: null,
    holds: [],
    logs: [],
    serviceAsked: 0,
  };
  const byHwnd = (h) => env.windows.find((w) => w.hwnd === h);
  const step = () => {
    for (let i = 0; i < perStep && env.pending.length; i++) {
      const w = env.pending.shift();
      if (w.above && stuck) continue;
      w.iconic = true;
    }
    if (!env.pending.length && env.toggles && !stuck) env.front = DESKTOP;
    for (const r of env.restoring.filter((x) => x.at <= env.t)) {
      r.w.iconic = false;
      env.landed.push(r.w.hwnd);
      env.restoring.splice(env.restoring.indexOf(r), 1);
    }
  };
  env.win = {
    foreground: () => env.front,
    isAbove: (h) => !!(byHwnd(h) && byHwnd(h).above),
    rootAt: (pt) => env.at[`${pt.x},${pt.y}`] || 0,
    shownWindows: () => env.windows.filter((w) => !w.iconic).map((w) => w.hwnd),
    isIconic: (h) => !!(byHwnd(h) && byHwnd(h).iconic),
    restore: (h) => {
      env.restored.push(h);
      env.unlandedAtRestore.push(env.restoring.length);
      if (env.restoreStartedAt == null) env.restoreStartedAt = env.t;
      if (hung.includes(h)) return true; // 命令发出去了，对方卡着不处理
      const delay = typeof restoreDelay === 'number' ? restoreDelay : restoreDelay[h] || 0;
      if (delay > 0) {
        env.restoring.push({ w: byHwnd(h), at: env.t + delay });
      } else {
        byHwnd(h).iconic = false;
        env.landed.push(h);
      }
      return true;
    },
    showDesktop: () => {
      if (!shell) return false;
      env.toggles += 1;
      env.pending = env.windows.filter((w) => !w.iconic);
      return true;
    },
    title: (h) => (byHwnd(h) ? byHwnd(h).title : ''),
    exeName: (h) => (byHwnd(h) ? byHwnd(h).exe : ''),
  };
  env.guard = createElevatedFront({
    win: env.win,
    sleep: async (ms) => {
      env.t += ms;
      step();
    },
    hold: (ms) => env.holds.push(ms),
    log: (m) => env.logs.push(m),
    now: () => env.t,
    // service：true / false 是解锁服务那条通道能不能用；不给就是没有这条通道（0.9.38 的行为）
    service:
      service === undefined
        ? null
        : {
            ready: async () => {
              env.serviceAsked += 1;
              return service;
            },
          },
  });
  env.byHwnd = byHwnd;
  return env;
}

const P = (x, y) => ({ x, y });

test('前台是普通窗口：点、滚照常注入，不碰桌面', async () => {
  const env = fake({ front: NOTEPAD });
  assert.equal(env.guard.front(), 0);
  assert.equal(await env.guard.beforePointer(P(100, 100), '点'), null);
  assert.equal(await env.guard.beforeKeys(), null);
  assert.equal(env.toggles, 0);
  assert.deepEqual(env.logs, []);
});

test('点到的就是管理员窗口：不注入、回 elevated，不去挪它；日志一分钟一条', async () => {
  const env = fake({ front: NOTEPAD });
  assert.equal(await env.guard.beforePointer(P(200, 200), '点'), 'elevated');
  assert.equal(await env.guard.beforePointer(P(200, 200), '点'), 'elevated');
  assert.equal(env.toggles, 0);
  assert.equal(env.logs.length, 1);
  assert.match(env.logs[0], /任务管理器.*taskmgr\.exe.*系统不让被控端操作它/);
  env.t += 60000;
  await env.guard.beforePointer(P(200, 200), '点');
  assert.equal(env.logs.length, 2);
});

test('管理员窗口在前台、点别的窗口：显示桌面把它最小化，别的窗口原样还原，然后照常注入', async () => {
  const env = fake();
  assert.equal(env.guard.front(), TASKMGR);
  assert.equal(await env.guard.beforePointer(P(100, 100), '手机在桌面上点了别的窗口'), null);
  assert.equal(env.toggles, 1);
  assert.equal(env.front, DESKTOP);
  assert.equal(env.byHwnd(TASKMGR).iconic, true, '管理员窗口留在最小化');
  // 从后往前还原，保持原来的前后顺序；本来就最小化着的、管理员窗口都不碰
  assert.deepEqual(env.restored, [NOTEPAD, CLAUDE_B, CLAUDE_A]);
  assert.equal(env.byHwnd(VS_SETUP).iconic, true);
  assert.ok(env.holds.length === 1 && env.holds[0] >= ESCAPE_TIMEOUT_MS, '叫平铺先别管最小化、还原');
  assert.equal(env.logs.length, 1);
  assert.match(env.logs[0], /任务管理器.*手机在桌面上点了别的窗口.*最小化，还原了 3 个/);
  // 之后前台是普通窗口，不用再挪
  assert.equal(await env.guard.beforePointer(P(300, 300), '点'), null);
  assert.equal(env.toggles, 1);
});

test('资源管理器一个个最小化：等数目不变了再还原，后最小化的也不漏', async () => {
  const env = fake({ perStep: 1 });
  // 管理员窗口排在最前，第一步就最小化了；前台要等全部最小化完才回到桌面
  assert.equal(await env.guard.beforePointer(P(300, 300), '点'), null);
  assert.deepEqual(env.restored.sort(), [CLAUDE_A, CLAUDE_B, NOTEPAD].sort());
  assert.ok(env.windows.filter((w) => !w.above).every((w) => !w.iconic));
});

test('前台已经回到桌面、最小化却还在继续：照样等它做完再还原', async () => {
  const env = fake({ perStep: 1 });
  // 资源管理器先把前台交出去，再慢慢最小化（Windows 11 实测前台 73 毫秒就换了）
  env.win.showDesktop = () => {
    env.toggles += 1;
    env.pending = env.windows.filter((w) => !w.iconic);
    env.pending.shift().iconic = true; // 任务管理器先没
    env.front = DESKTOP;
    return true;
  };
  assert.equal(await env.guard.beforePointer(P(100, 100), '点'), null);
  assert.deepEqual(env.restored, [NOTEPAD, CLAUDE_B, CLAUDE_A]);
});

test('还原是异步的：一个个等它真的还原出来再还原下一个，返回时都已经落位', async () => {
  // 不等的话，调用方紧接着把目标窗口切到前台，还原得慢的窗口在这之后才落下来、盖在目标窗口上面（docs/05 2.52）
  const env = fake({ restoreDelay: 45 });
  assert.equal(await env.guard.clear('手机要操作会话窗口'), true);
  assert.deepEqual(env.restored, [NOTEPAD, CLAUDE_B, CLAUDE_A]);
  assert.deepEqual(env.landed, [NOTEPAD, CLAUDE_B, CLAUDE_A], '落位的先后也是从后往前');
  assert.deepEqual(env.unlandedAtRestore, [0, 0, 0], '前一个还原出来了才发下一个');
  assert.ok(env.windows.filter((w) => !w.above).every((w) => !w.iconic), '返回时普通窗口都还原出来了');
  assert.ok(env.holds[0] >= ESCAPE_TIMEOUT_MS + RESTORE_TIMEOUT_MS, '平铺要等到还原做完才管事');
  assert.match(env.logs[0], /还原了 3 个/);
});

test('还原得有快有慢：慢的那个也等到了，先后不乱', async () => {
  const env = fake({ restoreDelay: { [CLAUDE_B]: 180 } });
  assert.equal(await env.guard.clear('手机要操作会话窗口'), true);
  assert.deepEqual(env.landed, [NOTEPAD, CLAUDE_B, CLAUDE_A]);
  assert.deepEqual(env.unlandedAtRestore, [0, 0, 0]);
});

test('有窗口卡住不还原：一个最多等 0.3 秒，后面的照样还原', async () => {
  const env = fake({ hung: [CLAUDE_B] });
  assert.equal(await env.guard.clear('手机要操作会话窗口'), true);
  assert.deepEqual(env.restored, [NOTEPAD, CLAUDE_B, CLAUDE_A]);
  assert.deepEqual(env.landed, [NOTEPAD, CLAUDE_A]);
  const waited = env.t - env.restoreStartedAt;
  assert.ok(waited >= RESTORE_EACH_MS && waited < RESTORE_EACH_MS + 50, `等了 ${waited} 毫秒`);
  assert.match(env.logs[0], /还原了 3 个/);
});

test('全都卡住：总共最多等 1 秒，还原命令一条不少', async () => {
  const extra = [31, 32, 33];
  const env = fake({ hung: [NOTEPAD, CLAUDE_A, CLAUDE_B, ...extra] });
  for (const hwnd of extra) env.windows.splice(4, 0, { hwnd, above: false, iconic: false, title: '窗口 ' + hwnd, exe: 'app.exe' });
  assert.equal(await env.guard.clear('手机要操作会话窗口'), true);
  assert.equal(env.restored.length, 6);
  const waited = env.t - env.restoreStartedAt;
  assert.ok(waited >= RESTORE_TIMEOUT_MS && waited < RESTORE_TIMEOUT_MS + 50, `等了 ${waited} 毫秒`);
});

test('管理员窗口挪不开：回 elevated，被连带最小化的窗口照样还原；半分钟内不再试', async () => {
  const env = fake({ stuck: true });
  assert.equal(await env.guard.beforePointer(P(100, 100), '点'), 'elevated');
  assert.equal(env.toggles, 1);
  assert.ok(env.t >= ESCAPE_TIMEOUT_MS, '最多等 1.5 秒');
  assert.equal(env.front, TASKMGR);
  assert.deepEqual(env.restored, [NOTEPAD, CLAUDE_B, CLAUDE_A]);
  assert.match(env.logs.at(-1), /它还在前台，半分钟内不再试/);
  // 半分钟内：直接回 elevated，不再让所有窗口闪一次
  env.t += 1000;
  assert.equal(await env.guard.beforePointer(P(100, 100), '点'), 'elevated');
  assert.equal(env.toggles, 1);
  // 过了半分钟再试
  env.t += RETRY_AFTER_MS;
  assert.equal(await env.guard.beforePointer(P(100, 100), '点'), 'elevated');
  assert.equal(env.toggles, 2);
});

test('找不到任务栏：回 elevated，什么都没动', async () => {
  const env = fake({ shell: false });
  assert.equal(await env.guard.beforePointer(P(100, 100), '点'), 'elevated');
  assert.equal(env.toggles, 0);
  assert.deepEqual(env.restored, []);
  assert.match(env.logs[0], /没找到任务栏/);
});

test('还原以后落点换成了管理员窗口：不注入', async () => {
  const env = fake();
  env.win.rootAt = (pt) => (env.front === DESKTOP ? VS_SETUP : CLAUDE_A);
  assert.equal(await env.guard.beforePointer(P(100, 100), '点'), 'elevated');
  assert.equal(env.toggles, 1);
});

test('管理员窗口在前台时按键、打字、粘贴：回 elevated，不挪它（不知道要给哪个窗口）', async () => {
  const env = fake();
  assert.equal(await env.guard.beforeKeys(), 'elevated');
  assert.equal(await env.guard.beforeKeys(), 'elevated');
  assert.equal(env.toggles, 0);
  assert.equal(env.logs.length, 1);
  assert.match(env.logs[0], /任务管理器.*按键、文字进不去/);
});

test('clear：前台不是管理员窗口时什么都不做（看单个会话窗口时切不到前台用）', async () => {
  const env = fake({ front: CLAUDE_B });
  assert.equal(await env.guard.clear('手机要操作会话窗口'), true);
  assert.equal(env.toggles, 0);
  const env2 = fake();
  assert.equal(await env2.guard.clear('手机要操作会话窗口'), true);
  assert.equal(env2.toggles, 1);
  assert.equal(env2.front, DESKTOP);
});

test('读不出完整性级别的前台窗口（系统进程）也按管理员窗口处理', async () => {
  // win32.isAboveUs 读不出级别时返回 true；这里只确认 elevated.js 完全按 isAbove 判断
  const env = fake({ front: 99 });
  env.windows.unshift({ hwnd: 99, above: true, iconic: false, title: '', exe: '' });
  assert.equal(await env.guard.beforeKeys(), 'elevated');
  assert.match(env.logs[0], /「无标题」（读不到进程）/);
});

test('没有权限隔离的平台（macOS）：什么都不拦', async () => {
  assert.equal(NO_ELEVATED.front(), 0);
  assert.equal(await NO_ELEVATED.clear('x'), true);
  assert.equal(await NO_ELEVATED.beforePointer(P(1, 1), 'x'), null);
  assert.equal(await NO_ELEVATED.beforeKeys(), null);
  assert.equal(NO_ELEVATED.needsService(P(1, 1)), false);
  // 和真的那个接口一样，main.js 不用分平台写
  const real = createElevatedFront({ win: {}, sleep: async () => {} });
  assert.deepEqual(Object.keys(NO_ELEVATED).sort(), Object.keys(real).sort());
});

// ---------------------------------------------------------------- 经解锁服务注入（管理员打开了"操作管理员窗口"）

test('needsService：前台是管理员窗口，或者鼠标落点是管理员窗口', () => {
  const env = fake({ front: NOTEPAD });
  assert.equal(env.guard.needsService(P(100, 100)), false);
  assert.equal(env.guard.needsService(P(200, 200)), true, '落点是任务管理器');
  assert.equal(env.guard.needsService(), false, '按键只看前台');
  const env2 = fake();
  assert.equal(env2.guard.needsService(P(100, 100)), true, '前台是任务管理器，点哪都进不去');
  assert.equal(env2.guard.needsService(), true);
});

test('needsService：给了目标窗口（打字、粘贴）就只看它自己，不看前台', () => {
  const env = fake(); // 前台是任务管理器
  assert.equal(env.guard.needsService(null, NOTEPAD), false, '给普通窗口的字不经服务，哪怕前台被管理员窗口抢走了');
  assert.equal(env.guard.needsService(null, TASKMGR), true, '看桌面时前台就是管理员窗口');
});

test('通道能用：点到管理员窗口可以注入，不回 elevated', async () => {
  const env = fake({ front: NOTEPAD, service: true });
  assert.equal(await env.guard.beforePointer(P(200, 200), '点'), null);
  assert.equal(env.toggles, 0);
  assert.equal(env.logs.length, 1);
  assert.match(env.logs[0], /任务管理器.*经解锁服务注入/);
  await env.guard.beforePointer(P(200, 200), '点');
  assert.equal(env.logs.length, 1, '一分钟记一条');
});

test('通道能用：管理员窗口在前台时点别的窗口，不用再让资源管理器把它最小化', async () => {
  const env = fake({ service: true });
  assert.equal(await env.guard.beforePointer(P(100, 100), '点'), null);
  assert.equal(env.toggles, 0);
  assert.deepEqual(env.restored, []);
  assert.equal(env.byHwnd(TASKMGR).iconic, false);
});

test('通道能用：管理员窗口在前台时按键、打字、粘贴可以注入', async () => {
  const env = fake({ service: true });
  assert.equal(await env.guard.beforeKeys(), null);
  assert.equal(env.toggles, 0);
});

test('通道用不了（没装服务、管理员没打开）：和没有这条通道时一样', async () => {
  const env = fake({ front: NOTEPAD, service: false });
  assert.equal(await env.guard.beforePointer(P(200, 200), '点'), 'elevated');
  const env2 = fake({ service: false });
  assert.equal(await env2.guard.beforeKeys(), 'elevated');
  assert.equal(await env2.guard.beforePointer(P(300, 300), '点'), null);
  assert.equal(env2.toggles, 1, '还是让资源管理器把它挪开');
  assert.deepEqual(env2.restored, [NOTEPAD, CLAUDE_B, CLAUDE_A]);
});

test('前台和落点都是普通窗口时不去问通道（不为普通操作去连解锁服务）', async () => {
  const env = fake({ front: NOTEPAD, service: true });
  assert.equal(await env.guard.beforePointer(P(100, 100), '点'), null);
  assert.equal(await env.guard.beforeKeys(), null);
  assert.equal(env.serviceAsked, 0);
});
