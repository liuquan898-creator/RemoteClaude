'use strict';
/**
 * macOS 上替用户点 Claude 界面（docs/12 第 4 节），对应 Windows 的 claude-ui.ps1：动作名、参数、输出的 JSON 都一样，
 * sessions/index.js 的打开、新建、关闭会话和确认框流程两边共用。
 *
 * 在单独的进程里跑（被控端用 Electron 的 utilityProcess 启动，见 platform/darwin/index.js 的 createSessionUi）：
 * 辅助功能接口要一来一回问 Claude，Claude 卡住时卡的是这个进程，被控端主进程照常。也可以直接用 node 跑来排查：
 *   node host/sessions/mac-ui.js --Action dump --Hwnd <窗口编号>
 * 输出最后一行是结果 JSON：{ ok: true, ... } 或 { ok: false, code, step? }。
 *
 * 用辅助功能（AX）接口，不动鼠标键盘。Claude 是 Electron 程序，网页内容的辅助功能树要先打开（AXManualAccessibility）才有。
 * 认的是界面上的字（简体中文和英文），和 claude-ui.ps1 的 $L 一样；Mac 上"在新窗口中新建会话"在系统菜单栏的"文件"菜单里。
 * 动作：
 *   popout   主窗口里按"<会话名> 的更多选项 > 打开方式 > 新建窗口"
 *   newwin   菜单栏"文件 > 在新窗口中新建会话"
 *   pickenv  新会话窗口里选环境
 *   checkdoc 会话窗口里的页面是不是这个会话（Claude 复用窗口时可能停在别的会话上）
 *   close    按窗口的关闭按钮
 *   dialog   按会话里桌面端自己弹的确认框（"允许一次""拒绝""始终允许"），Probe=1 时只看不按
 *   dump     把窗口的辅助功能树打出来（排查 Claude 改了界面时用）
 */
const native = require('../platform/darwin/native');

const ax = native.ax;

const L = {
  moreOptions: ['{0} 的更多选项', 'More options for {0}'],
  openIn: ['打开方式', 'Open in'],
  newWindow: ['新建窗口', 'New window'],
  file: ['文件', 'File'],
  newInWindow: ['在新窗口中新建会话', 'New Session in New Window'],
  // Claude 18.57950（Windows 上 2026-12-10 实测）把上面那项换成了"文件 > 新建窗口"（英文 New Window，查自程序包文案）。
  // 菜单是同一份定义，Mac 上应该也一样，但没在 macOS 上试过。两项都有时按旧的那项
  fileNewWindow: ['新建窗口', 'New Window'],
  envPrefix: ['环境：', 'Environment: '],
  envSearch: ['搜索环境', 'Search environments'],
  allowOnce: ['允许一次', 'Allow once'],
  moreAllow: ['更多允许选项', 'More allow options'],
  alwaysAllow: ['始终允许', 'Always allow'],
  deny: ['拒绝', 'Deny'],
};

const ATTRS = ['AXRole', 'AXSubrole', 'AXTitle', 'AXDescription', 'AXValue', 'AXEnabled', 'AXFocused', 'AXPosition', 'AXSize', 'AXChildren'];
/** 这些元素下面不会有要找的按钮、菜单项（文字、图片、输入框里的内容），不往下走，省得一个个去问 Claude */
const LEAF_ROLES = new Set(['AXStaticText', 'AXImage', 'AXTextArea', 'AXTextField', 'AXHeading', 'AXLink']);
const BUTTON_ROLES = new Set(['AXButton', 'AXPopUpButton', 'AXMenuButton', 'AXDisclosureTriangle']);
/** 一次最多看这么多个元素（很长的会话有几千个） */
const MAX_NODES = 30000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b64 = (s) => Buffer.from(String(s), 'utf8').toString('base64');
const fromB64 = (s) => (s ? Buffer.from(String(s), 'base64').toString('utf8') : '');

function args() {
  const out = {};
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 2) out[argv[i].replace(/^--?/, '')] = argv[i + 1];
  return out;
}

let finished = false;
/** 输出结果后退出。macOS 上写管道是异步的，写完（回调）再退出，不然结果可能丢在半路（2026-12-04 实测） */
function finish(obj) {
  if (finished) return;
  finished = true;
  process.stdout.write(JSON.stringify(obj) + '\n', () => process.exit(0));
}

class StepError extends Error {
  constructor(code, step, extra) {
    super(code);
    this.result = { ok: false, code, ...(step ? { step } : {}), ...(extra || {}) };
  }
}

// ---------------------------------------------------------------- 辅助功能树

/** 一个元素的快照：role、name、位置、能不能用、子元素 */
function snap(el) {
  const a = ax.axReadMany(el, ATTRS);
  const pos = a.AXPosition || null;
  const size = a.AXSize || null;
  return {
    el,
    role: a.AXRole || '',
    subrole: a.AXSubrole || '',
    title: typeof a.AXTitle === 'string' ? a.AXTitle : '',
    desc: typeof a.AXDescription === 'string' ? a.AXDescription : '',
    value: typeof a.AXValue === 'string' ? a.AXValue : '',
    enabled: a.AXEnabled !== false,
    focused: a.AXFocused === true,
    x: pos ? pos.x : 0,
    y: pos ? pos.y : 0,
    w: size ? size.width : 0,
    h: size ? size.height : 0,
    kids: Array.isArray(a.AXChildren) ? a.AXChildren : [],
  };
}

/** 给人看的名字：Chromium 把按钮上的字放在 AXTitle，aria-label 放在 AXDescription */
const nameOf = (n) => n.title || n.desc || n.value || '';

/** 从 root 往下走，visit(n) 返回 false 时不看它的子元素 */
function walk(root, visit, limit = MAX_NODES) {
  const queue = [root];
  let count = 0;
  while (queue.length && count < limit) {
    const n = snap(queue.shift());
    count++;
    if (visit(n) === false || LEAF_ROLES.has(n.role)) continue;
    queue.push(...n.kids);
  }
}

/** 窗口编号 → 它在辅助功能里的元素和所属程序；顺便打开 Claude 网页内容的辅助功能树 */
function openWindow(hwnd) {
  const info = native.windowInfo(hwnd);
  if (!info) return null;
  const app = ax.axApp(info.pid);
  if (!app) return null;
  // Electron 程序默认不把网页内容交给辅助功能（除非开着旁白），设了这个才有（Chromium 认）
  ax.AXUIElementSetAttributeValue(app, ax.cfs('AXManualAccessibility'), ax.kCFBooleanTrue);
  ax.AXUIElementSetMessagingTimeout(app, 2);
  const list = ax.axWindows(info.pid) || [];
  const w = list.find((x) => x.id === hwnd);
  for (const x of list) if (x !== w) ax.CFRelease(x.el);
  if (!w) return null;
  return { app, el: w.el, pid: info.pid, bounds: info.bounds };
}

/** 在屏幕上（在窗口范围里、有大小）的元素 */
function onScreen(n, win) {
  if (n.w <= 0 || n.h <= 0 || !win.bounds) return n.w > 0 && n.h > 0;
  const b = win.bounds;
  return n.x + n.w > b.left && n.x < b.left + b.width && n.y + n.h > b.top && n.y < b.top + b.height;
}

/** 找名字在 names 里（prefix 为真时按开头认）的元素，role 在 roles 里；几个都对上时取最靠上的。没有返回 null */
function findNamed(root, win, roles, names, { prefix = false, visible = true } = {}) {
  let best = null;
  walk(root, (n) => {
    if (!roles.has(n.role)) return;
    const name = nameOf(n);
    if (!names.some((x) => (prefix ? name.startsWith(x) : name === x))) return;
    if (visible && !onScreen(n, win)) return;
    if (!best || n.y < best.y) best = n;
  });
  return best;
}

function press(n) {
  return ax.AXUIElementPerformAction(n.el, ax.cfs('AXPress')) === 0;
}

/** 找到元素并按下去，直到成功或超时（Claude 的界面边加载边重画，刚找到的元素可能马上失效，所以找和按一起重试） */
async function pressStep(step, find, ms) {
  const deadline = Date.now() + ms;
  do {
    try {
      const n = find();
      if (n && press(n)) return n;
    } catch {}
    await sleep(150);
  } while (Date.now() < deadline);
  throw new StepError('ui-missing', step);
}

async function waitTrue(test, ms) {
  const deadline = Date.now() + ms;
  do {
    try {
      if (test()) return true;
    } catch {}
    await sleep(150);
  } while (Date.now() < deadline);
  return false;
}

const ROLE = {
  button: BUTTON_ROLES,
  menuItem: new Set(['AXMenuItem', 'AXMenuItemRadio', 'AXMenuItemCheckbox']),
  radio: new Set(['AXRadioButton', 'AXMenuItemRadio', 'AXMenuItem']),
  field: new Set(['AXTextField', 'AXSearchField', 'AXComboBox']),
  webArea: new Set(['AXWebArea']),
};

// ---------------------------------------------------------------- 动作

/**
 * "<会话名> 的更多选项 > 打开方式 > 新建窗口"。每一轮看界面上现在有什么再决定按哪个：
 * 主窗口刚收到打开会话的链接，界面还在重画，刚打开的菜单会被关掉（2026-12-04 Mac 上实测），一步步按死了就卡在半路；
 * "更多选项"是开关，菜单开着时再按会把它关上，所以只在菜单没开时按它
 */
async function popout(win, a) {
  const title = fromB64(a.Title);
  if (!title) return { ok: false, code: 'bad-args' };
  const names = L.moreOptions.map((f) => f.replace('{0}', title));
  const deadline = Date.now() + (Number(a.TimeoutMs) || 30000);
  let step = 'more-options';
  while (Date.now() < deadline) {
    try {
      const nw = findNamed(win.el, win, ROLE.menuItem, L.newWindow);
      if (nw && press(nw)) return { ok: true };
      const oi = findNamed(win.el, win, ROLE.menuItem, L.openIn);
      if (oi) {
        step = 'new-window';
        press(oi);
        await waitTrue(() => !!findNamed(win.el, win, ROLE.menuItem, L.newWindow), 1500);
        continue;
      }
      // 标题栏上的"更多选项"比侧栏里的靠上
      const mo = findNamed(win.el, win, ROLE.button, names);
      if (mo) {
        step = 'open-in';
        press(mo);
        await waitTrue(() => !!findNamed(win.el, win, ROLE.menuItem, L.openIn), 1500);
        continue;
      }
    } catch {}
    await sleep(200);
  }
  return { ok: false, code: 'ui-missing', step };
}

/**
 * 菜单项的名字是不是 n：一模一样，或者是"n 快捷键"（Windows 上 Claude 18.57950 起菜单项名字后面带快捷键，
 * Mac 的系统菜单快捷键另放在 AXMenuItemCmdChar 里，名字里应该没有，这里只是以防万一）。和 claude-ui.ps1 的 Test-MenuName 一样
 */
function isMenuName(name, n) {
  if (name === n) return true;
  if (!name.startsWith(n + ' ')) return false;
  return /^(\S+\+\S+|F\d{1,2})$/.test(name.slice(n.length + 1));
}

/**
 * 菜单栏"文件 > 新建窗口"（旧版"文件 > 在新窗口中新建会话"）：系统菜单，按菜单项不用把菜单打开。
 * 只在"文件"菜单里找，所以不会和"打开方式 > 新建窗口"串
 */
async function newwin(win, a) {
  const findItem = () => {
    const bar = ax.axCopy(win.app, 'AXMenuBar');
    if (!bar) return null;
    let file = null;
    walk(bar, (n) => {
      if (n.role === 'AXMenuBarItem' && L.file.includes(nameOf(n))) file = n;
      return n.role === 'AXMenuBar';
    }, 50);
    if (!file) throw new StepError('ui-missing', 'file');
    let older = null;
    let newer = null;
    walk(file.el, (n) => {
      if (n.role === 'AXMenuItem' && n.enabled) {
        const name = nameOf(n);
        if (L.newInWindow.some((x) => isMenuName(name, x))) older = n;
        else if (L.fileNewWindow.some((x) => isMenuName(name, x))) newer = n;
      }
      return n.role !== 'AXMenuItem';
    }, 200);
    return older || newer;
  };
  const deadline = Date.now() + (Number(a.TimeoutMs) || 5000);
  for (;;) {
    let step = 'new-in-window';
    try {
      const item = findItem();
      if (item && press(item)) return { ok: true };
    } catch (err) {
      if (err instanceof StepError) step = err.result.step;
    }
    if (Date.now() >= deadline) return { ok: false, code: 'ui-missing', step };
    await sleep(200);
  }
}

async function pickenv(win, a) {
  const name = fromB64(a.EnvName);
  if (!name) return { ok: false, code: 'bad-args' };
  const want = L.envPrefix.map((p) => p + name);
  const chip = () => findNamed(win.el, win, ROLE.button, L.envPrefix, { prefix: true });
  const isWanted = () => {
    const b = chip();
    return !!b && want.includes(nameOf(b));
  };
  // 新窗口刚出来，输入框要等一会儿才有；已经是这个环境就不用选
  if (!(await waitTrue(() => !!chip(), Number(a.TimeoutMs) || 15000))) return { ok: false, code: 'ui-missing', step: 'env-button' };
  if (await waitTrue(isWanted, 300)) return { ok: true, already: true };
  await pressStep('env-button', chip, 5000);
  // 搜索框里填上环境名，列表里只剩对得上的
  const field = await waitTrue(() => !!findNamed(win.el, win, ROLE.field, L.envSearch), 3000);
  if (field) {
    const f = findNamed(win.el, win, ROLE.field, L.envSearch);
    if (f) ax.AXUIElementSetAttributeValue(f.el, ax.cfs('AXValue'), ax.cfs(name));
  }
  // 环境选项的名字是"<环境名> ，编辑环境，右方向键"这样的，按开头认
  const rx = new RegExp('^' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(\\s*[，,]|$)');
  await pressStep(
    'env-option',
    () => {
      let hit = null;
      walk(win.el, (n) => {
        if (!hit && ROLE.radio.has(n.role) && rx.test(nameOf(n)) && onScreen(n, win)) hit = n;
      });
      return hit;
    },
    3000
  );
  if (!(await waitTrue(isWanted, 3000))) return { ok: false, code: 'ui-missing', step: 'env-confirm' };
  return { ok: true };
}

async function checkdoc(win, a) {
  const title = fromB64(a.Title);
  const timeout = Number(a.TimeoutMs) || 20000;
  const settle = Number(a.SettleMs) || 6000;
  const started = Date.now();
  let seen = [];
  do {
    try {
      const names = [];
      walk(win.el, (n) => {
        if (n.role === 'AXWebArea') names.push(nameOf(n));
      });
      seen = names;
      if (names.some((n) => n === title || n.startsWith(title + ' - '))) return { ok: true, ms: Date.now() - started };
      const other = names.filter((n) => n && n !== 'Claude');
      if (other.length && Date.now() - started >= settle) {
        return { ok: false, code: 'stuck', reason: 'other', ms: Date.now() - started, seen: b64(seen.join(' | ')) };
      }
    } catch {}
    await sleep(150);
  } while (Date.now() - started < timeout);
  return { ok: false, code: 'stuck', reason: 'loading', ms: Date.now() - started, seen: b64(seen.join(' | ')) };
}

async function close(win) {
  const btn = ax.axCopy(win.el, 'AXCloseButton');
  if (!btn) return { ok: false, code: 'ui-missing', step: 'close' };
  return ax.AXUIElementPerformAction(btn, ax.cfs('AXPress')) === 0 ? { ok: true } : { ok: false, code: 'ui-missing', step: 'close' };
}

/** 从按钮往上找第一层带文字的，就是这个框（标题、说明）；只在文字很少的那几层里核对网站名 */
function dialogText(anchor, want) {
  let text = '';
  let p = anchor.el;
  for (let i = 0; i < 8 && p; i++) {
    const parent = ax.axCopy(p, 'AXParent');
    if (!parent) break;
    p = parent;
    const parts = [];
    walk(p, (n) => {
      if (n.role === 'AXStaticText' && (n.value || n.title)) parts.push(n.value || n.title);
    }, 400);
    if (!parts.length) continue;
    if (parts.length > 12) break;
    text = parts.join('');
    if (!want || text.includes(want)) break;
  }
  return text;
}

async function dialog(win, a) {
  const choice = a.Choice;
  if (!['allow', 'deny', 'always'].includes(choice)) return { ok: false, code: 'bad-args' };
  const want = fromB64(a.Expect);
  const findPair = () => {
    let anchor = null;
    const denies = [];
    const alwayses = [];
    // 框可能被滚到看不见的地方，所以不要求在屏幕上；万一有几个框，取最靠下的
    walk(win.el, (n) => {
      if (!BUTTON_ROLES.has(n.role) || !n.enabled) return;
      const name = nameOf(n);
      if (L.allowOnce.includes(name) || L.moreAllow.includes(name)) {
        if (!anchor || n.y > anchor.y) anchor = n;
      } else if (L.deny.includes(name)) denies.push(n);
      else if (L.alwaysAllow.includes(name)) alwayses.push(n);
    });
    if (!anchor) return null;
    const sameRow = (list) => list.find((b) => Math.abs(b.y - anchor.y) < 40) || null;
    const deny = sameRow(denies);
    if (!deny) return null;
    return { allow: anchor, deny, always: sameRow(alwayses), inMenu: L.moreAllow.includes(nameOf(anchor)) };
  };
  let found = null;
  if (!(await waitTrue(() => (found = findPair()), Number(a.TimeoutMs) || 5000))) return { ok: false, code: 'ui-missing', step: 'dialog-buttons' };
  const text = dialogText(found.allow, want);
  const seen = text.slice(0, 300);
  if (want && !text.includes(want)) return { ok: false, code: 'mismatch', seen: b64(seen) };
  const btn = choice === 'allow' ? found.allow : choice === 'always' ? found.always : found.deny;
  if (!btn) return { ok: false, code: 'ui-missing', step: 'dialog-always', seen: b64(seen) };
  const viaMenu = choice === 'allow' && found.inMenu;
  const hadFocus = btn.focused;
  if (a.Probe === '1') return { ok: true, probe: true, focused: hadFocus, menu: found.inMenu, always: !!found.always, seen: b64(seen) };
  // Windows 上实测焦点不在按钮上时第一次"按"只是把焦点移过来（claude-ui.ps1），这里也先把焦点放上去、等一下再按
  if (!hadFocus) {
    ax.AXUIElementSetAttributeValue(btn.el, ax.cfs('AXFocused'), ax.kCFBooleanTrue);
    await sleep(400);
  }
  if (!press(btn)) return { ok: false, code: 'ui-missing', step: 'dialog-press' };
  if (viaMenu) {
    // "允许一次"在"更多允许选项"的下拉里：展开后再按里面的那一项
    let item = null;
    const ok = await waitTrue(() => {
      walk(win.el, (n) => {
        if (!item && n.role !== 'AXStaticText' && n.enabled && L.allowOnce.includes(nameOf(n))) item = n;
      });
      return !!item;
    }, 4000);
    if (!ok) return { ok: false, code: 'ui-missing', step: 'dialog-menu' };
    if (!press(item)) return { ok: false, code: 'ui-missing', step: 'dialog-menu-press' };
    return { ok: true, focused: hadFocus, menu: true, seen: b64(seen) };
  }
  return { ok: true, focused: hadFocus, menu: false, seen: b64(seen) };
}

/** 排查用：把窗口（或菜单栏）的辅助功能树打出来 */
function dump(win, a) {
  const lines = [];
  const root = a.Menu === '1' ? ax.axCopy(win.app, 'AXMenuBar') : win.el;
  const limit = Number(a.Limit) || 3000;
  const visit = (el, depth) => {
    if (lines.length >= limit || depth > 40) return;
    const n = snap(el);
    lines.push(`${'  '.repeat(depth)}${n.role}${n.subrole ? '/' + n.subrole : ''} "${nameOf(n).slice(0, 80)}" @${Math.round(n.x)},${Math.round(n.y)} ${Math.round(n.w)}x${Math.round(n.h)}${n.enabled ? '' : ' disabled'}${n.focused ? ' focused' : ''}`);
    if (n.role === 'AXStaticText') return;
    for (const k of n.kids) visit(k, depth + 1);
  };
  if (root) visit(root, 0);
  process.stderr.write(lines.join('\n') + '\n');
  return { ok: true, nodes: lines.length };
}

const ACTIONS = { popout, newwin, pickenv, checkdoc, close, dialog, dump };

async function main() {
  const a = args();
  const fn = ACTIONS[a.Action];
  if (!fn) return finish({ ok: false, code: 'bad-args' });
  if (!native.accessibilityTrusted()) return finish({ ok: false, code: 'no-permission', step: 'accessibility' });
  const win = openWindow(Number(a.Hwnd));
  if (!win) return finish({ ok: false, code: 'no-window' });
  try {
    finish(await fn(win, a));
  } catch (err) {
    if (err instanceof StepError) finish(err.result);
    process.stderr.write(String(err && err.stack ? err.stack : err) + '\n');
    finish({ ok: false, code: 'failed' });
  }
}

main();
