'use strict';
/**
 * 从控制端浏览、打开、新建 Claude 会话（协议文档 2.5，说明见 docs/07-claude-sessions.md）。
 *
 *   - 列表：读 Claude 桌面端的本地记录（catalog.js）。
 *   - 打开：会话已经开成单独窗口就直接用那个窗口；否则用 Claude 自己的链接
 *     claude://code/continue?session=<id> 让主窗口打开它，再替用户按"更多选项 > 打开方式 > 新建窗口"。
 *     动窗口以前先叫醒显示器（息屏时 Claude 复用的窗口不刷新画面）；Claude 给的窗口卡在别的页面上时关掉重开一次。
 *   - 新建：让主窗口出来，按"菜单 > 文件 > 新建窗口"（Claude 18.57950 起；旧版是"在新窗口中新建会话"，两种都认），
 *     再在新窗口里选环境。菜单走不通时改用链接 claude://code/new?window=new 让 Claude 开新窗口（18.57950 实测可以）。
 *     选完环境，新窗口的侧边栏展开着就收起来一次；那时收着的，之后被平铺挪到宽的位置、展开了再收一次（用户 2026-12-20 选的"自动收起"）。
 *   - 关闭：给会话窗口发 WM_CLOSE，和点窗口的 × 一样。Claude 只是把窗口藏起来留着复用，会话照常在后台跑。
 * 点菜单靠 claude-ui.ps1（Windows 界面自动化，不动鼠标键盘）；macOS 上是 mac-ui.js（辅助功能接口，docs/12 第 4 节），
 * 由被控端经 runUi 传进来，动作和结果一样。打开和新建同一时间只做一件。
 */
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const catalog = require('./catalog');
const dirsLib = require('./dirs');
const { isMainTitle } = require('../claudewindow');

const SCRIPT = path.join(__dirname, 'claude-ui.ps1').replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
const POWERSHELL = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
/** Claude 没在运行时，链接会先把它启动起来，要等久一点 */
const MAIN_WAIT_MS = 25000;
const NEW_WINDOW_WAIT_MS = 10000;
/** 让主窗口出来、停在新建会话页面上的链接 */
const NEW_LINK = 'claude://code/new';
/**
 * 让 Claude 直接开一个"新会话"窗口的链接（和 Windows 跳转列表里的"新建窗口"同一个）。
 * Claude 18.57950.2.0 的程序包里，这个链接在 Claude 已经在运行、代码功能开着时调 dispatchNewWindow，
 * 和"文件 > 新建窗口"一样；不满足时（比如冷启动）当成普通的 claude://code/new，让主窗口停在新建会话页面。
 * 只在菜单走不通时当后备用：旧版不认 window=new，用了只会让主窗口跳到新建会话页面、不出新窗口
 */
const NEW_WINDOW_LINK = 'claude://code/new?window=new';
/** 界面自动化失败时，日志里最多写多少字的菜单项名字 */
const MAX_SEEN_LOG = 300;
/** describeShellPage 只读 Claude 日志（main.log，满 10 MB 换文件）最后这么多字节 */
const SHELL_LOG_TAIL = 4 * 1024 * 1024;
/** 新建会话第一次没找到"菜单"、发了链接以后，等别的标题像主窗口的窗口出现多久；没有就还用原来那个 */
const MAIN_RETRY_WAIT_MS = 3000;
/** 新开的会话窗口里页面显示着别的会话，过了这么久还没换过来就算卡住 */
const STUCK_SETTLE_MS = 6000;
/**
 * 页面一直没显示出内容（还在加载）最多等多久。2026-11-19 实测一个 6 MB 记录的会话在复用的窗口里 6 秒没显示出来，
 * 被当成卡住关掉了，几分钟后再开却 1.5 秒就好了，所以多等一会儿。两次都等满也在手机的 60 秒超时以内
 */
const STUCK_CHECK_MS = 20000;
const UI_TIMEOUT_MS = 30000;
/**
 * "菜单"或"更多选项"按下去了、后面的菜单项却没等到时，隔多久把整个动作再做一次、最多再做几次。
 * 2026-12-09 电脑重启后 Claude 没在运行，链接把它冷启动起来，被控端按下"菜单"后 Claude 把页面整个换了一次
 * （日志里 popout-restore 的 Page replaced），菜单没了，等"文件"等满 3 秒就报 ui-missing: file。
 * Claude 启动好以后同样的操作是正常的，所以隔一会儿重做一遍就行
 */
const UI_RETRY_WAIT_MS = 1000;
const UI_RETRY_MAX = 2;
/**
 * 属于上面这种情况的步骤：newwin 的"文件""在新窗口中新建会话"（新版是"新建窗口"，step 名还叫 new-in-window），
 * popout 的"打开方式""新建窗口"（macOS 的 mac-ui.js 用同样的名字）
 */
const NEWWIN_RETRY_STEPS = new Set(['file', 'new-in-window']);
const POPOUT_RETRY_STEPS = new Set(['open-in', 'new-window']);
/**
 * 新会话窗口出来以后，等里面的环境按钮最多多久（传给 pickenv 的 TimeoutMs；原来用脚本的默认值 10 秒）。
 * 平时一秒内就有；2026-12-13 22:14 电脑刚开机、Claude 刚自启动完时新建会话，新窗口出来后 10 秒还没找到按钮
 * （ui-missing env-button），用户随后截图里按钮是在的，没能复现。可能是 Claude 刚启动时页面出来得慢，放宽到 20 秒：
 * 只在找不到时多等；Claude 已经在运行时，开窗口加上这 20 秒也在手机的 60 秒以内
 */
const ENV_BUTTON_WAIT_MS = 20000;
/** 收侧边栏时等标题栏上的侧边栏按钮出来最多多久（选完环境以后才收，页面早就出来了，平时一下就找到） */
const SIDEBAR_WAIT_MS = 3000;
/**
 * 手机新建的窗口没收过侧边栏的，平铺重排完过多久去看（afterArrange）。窗口变宽后 Claude 0.3 秒内就把侧边栏展开了，
 * 窗口整个被别的窗口盖住时 3 秒内也展开了（2026-12-20 实测）；平铺 1.2 秒后还会复查一次新窗口的位置，等它做完
 */
const SIDEBAR_AFTER_ARRANGE_MS = 2000;
/** 到点时正在打开、新建会话，过多久再看 */
const SIDEBAR_BUSY_RETRY_MS = 3000;
/** 到点时锁着屏，过多久再看（解锁以后平铺不一定重排，所以要自己再看） */
const SIDEBAR_LOCKED_RETRY_MS = 60000;
/**
 * 窗口宽到多少（换算成 CSS 像素：物理宽度除以缩放）才去看侧边栏。实测 Claude 的新会话窗口 700 收着、720 展开
 * （100% 缩放，2026-12-20），往下放宽一点；又要比平铺常排的窄位置（2 号屏 654）宽：窄的窗口侧边栏本来就收着，
 * 不白跑界面自动化，也不动用户在窄窗口里自己展开的侧边栏
 */
const SIDEBAR_MIN_CSS_WIDTH = 680;
/** 每个窗口收侧边栏最多失败几次，之后不再管 */
const SIDEBAR_MAX_FAILS = 3;
/** 名单里最多记几个窗口（多了丢最早的） */
const SIDEBAR_MAX_WATCH = 20;
/** 新建环境时环境名最长多少字 */
const MAX_ENV_NAME = 60;
/** 发了 WM_CLOSE 后等窗口消失多久；实测 Claude 的会话窗口 40 毫秒就藏起来了 */
const CLOSE_WAIT_MS = 3000;
/**
 * 电脑这么久没人操作，就当显示器可能已经关了（Windows 里关显示器的时间最短能设成 1 分钟）。
 * 显示器关着时，Claude 从窗口池里拿出来复用的会话窗口不刷新画面，页面一直停在它关掉以前的样子：
 * 2026-11-19、11-20 两次"打开会话卡住"一共 13 次失败，全在息屏的时段里（docs/07 第 6 节）
 */
const IDLE_MAYBE_DISPLAY_OFF_S = 60;
/** 叫醒显示器后等这么久再去动 Claude 的窗口，让 Claude 先知道屏幕亮了 */
const WAKE_SETTLE_MS = 1000;
/** 会话窗口出来以后，等它显示内容的这段时间里每隔这么久再动一下鼠标（实测停住的窗口动一下，半秒就显示对了） */
const NUDGE_EVERY_MS = 1500;
/** 在会话窗口里找确认框的按钮最多等多久：窗口本来就开着（实测 0.4 秒就找到）、刚为它开出来的（页面还在加载） */
const DIALOG_WAIT_MS = 5000;
const DIALOG_WAIT_NEW_MS = 15000;
/** 找"建议的任务"卡片最多等多久：会话接着往下走了的话，要一页一页往上翻着找 */
const CARD_WAIT_MS = 20000;
/** 只看确认框上写的什么（peekDialog）时，找框最多等多久 */
const PEEK_WAIT_MS = 3000;
/**
 * Claude 的普通窗口：Windows 上是 Chromium 的窗口类名，macOS 上平台层给的是辅助功能里的普通窗口（platform/darwin/native.js）
 */
const APP_WINDOW_CLASSES = new Set(['Chrome_WidgetWin_1', 'AXStandardWindow']);
/** 能替用户按的确认框按钮：传给 claude-ui.ps1 的写法 -> 按钮上的字 */
const DIALOG_CHOICES = { allow: '允许一次', deny: '拒绝', always: '始终允许' };
/** 能替用户按的"建议的任务"卡片按钮，写法同上 */
const CARD_CHOICES = { start: '开始会话', here: '在此处操作', dismiss: '忽略' };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b64 = (s) => Buffer.from(String(s), 'utf8').toString('base64');
const fromB64 = (s) => (typeof s === 'string' && s ? Buffer.from(s, 'base64').toString('utf8') : '');
const secs = (ms) => (Number(ms) / 1000).toFixed(1);

/**
 * popout、newwin 在菜单里半路失败时，脚本带回的当时屏幕上的菜单项名字（seen）和菜单有没有收起来（menuLeft），
 * 写进日志的那一段；没有时是空串。Claude 改了菜单文字时（2026-12-10 升级到 18.57950 就是这样）看日志就知道现在叫什么
 */
function describeMenus(ui) {
  if (!ui) return '';
  const seen = fromB64(ui.seen).slice(0, MAX_SEEN_LOG);
  return `${seen ? `；当时屏幕上的菜单项：${seen}` : ''}${ui.menuLeft ? '；菜单没能收起来' : ''}`;
}

/**
 * pickenv 带回的当时的情况（claude-ui.ps1 的 Add-EnvButtonInfo、Add-EnvMenuInfo），写进日志的那一段；没有时是空串。
 * 2026-12-13 22:14 那次 env-button 没能复现，日志里只有"ui-missing env-button"，看不出按钮是没出来、还是在但不在屏幕上，
 * 所以带上：名字像环境按钮的按钮在不在屏幕上、位置，窗口的位置和状态，当时窗口里有哪些按钮、页面标题；
 * 展开下拉以后失败的：在下拉里还是整个窗口里找的、选项怎么按的、搜索框里是什么、下拉里有哪些选项、下拉收没收起来。
 * 2026-12-20 起还带入口按钮叫什么：开始时（chip）、第一次选完（chip1，选了两次时）、失败时（chipNow）。Claude 19.39161 里入口
 * 不一定叫"环境：…"，还会叫"文件夹：…""仓库：…"；从这两种选环境，第一下常常只把那个环境的文件夹带进来，要再选一次（claude-ui.ps1 的 pickenv）
 */
function describePick(ui) {
  if (!ui) return '';
  const parts = [];
  const short = (v, n = 200) => String(v).slice(0, n);
  const chipText = (v) => fromB64(v).slice(0, 100);
  if (ui.onscreen != null || ui.offscreen != null) {
    const where = ui.offRects ? `（位置 ${short(ui.offRects)}）` : '';
    parts.push(`像环境入口的按钮（"环境：""文件夹：""仓库："开头）在屏幕上 ${Number(ui.onscreen) || 0} 个、不在屏幕上 ${Number(ui.offscreen) || 0} 个${where}`);
  }
  if (ui.chip) parts.push(`入口是"${chipText(ui.chip)}"`);
  if (Number(ui.picks) > 1) parts.push(`选了 ${Number(ui.picks)} 次${ui.chip1 != null ? `，第一次选完入口变成"${chipText(ui.chip1) || '（没找到）'}"` : ''}`);
  if (ui.chipNow != null) parts.push(`最后入口是"${chipText(ui.chipNow) || '（没找到）'}"`);
  if (ui.winRect) parts.push(`窗口位置 ${short(ui.winRect, 60)}${ui.winState ? `（${short(ui.winState, 20)}）` : ''}`);
  if (ui.scrolled) parts.push(`试着把不在屏幕上的环境按钮滚进来 ${Number(ui.scrolled) || 0} 次`);
  if (ui.buttons != null) parts.push(`当时窗口里的按钮：${fromB64(ui.buttons).slice(0, MAX_SEEN_LOG) || '（没有）'}`);
  if (ui.docs != null) parts.push(`页面标题：${fromB64(ui.docs).slice(0, MAX_SEEN_LOG) || '（空）'}`);
  if (ui.scope === 'menu') parts.push('在环境下拉里找的');
  else if (ui.scope === 'window') parts.push('没找到环境下拉，在整个窗口里找的');
  // Claude 19.39161 起下拉分两层：第一层有搜索框，全部环境在"环境"子菜单里（claude-ui.ps1 的 pickenv、newenv）
  if (ui.level === 'menu') parts.push('在下拉第一层');
  else if (ui.level === 'submenu') parts.push('下拉第一层没有搜索框，走的"环境"子菜单');
  if (ui.searchBy === 'only-edit') parts.push('搜索框的名字没对上，用的下拉里唯一的输入框');
  if (ui.more) parts.push('按了"再显示 N 项"');
  if (ui.how) parts.push(`选项是用 ${ui.how === 'select' ? 'Select' : 'Invoke'} 按的`);
  if (ui.typed != null) parts.push(`搜索框里是：${fromB64(ui.typed).slice(0, 100) || '（空）'}`);
  if (ui.seen != null) parts.push(`当时下拉里的选项：${fromB64(ui.seen).slice(0, MAX_SEEN_LOG) || '（没有）'}`);
  if (ui.subSeen != null) parts.push(`"环境"子菜单里的：${fromB64(ui.subSeen).slice(0, MAX_SEEN_LOG) || '（没有）'}`);
  if (ui.menuLeft) parts.push('下拉没能收起来');
  const err = fromB64(ui.err).slice(0, 200);
  if (err) parts.push(`出错：${err}`);
  return parts.map((p) => '；' + p).join('');
}

/**
 * popout 卡在第一步"<标题> 的更多选项"时脚本带回的主窗口当时的情况（claude-ui.ps1 的 Add-PopoutInfo），写进日志的那一段；
 * 没有时是空串。2026-12-19 Claude 19.39161 上手机打开会话连着两次 ui-missing: more-options，日志里没有别的线索，
 * 事后也没能复现，所以带上：找了几轮、几轮找到了按不下去、名字对得上的按钮在不在屏幕上和位置、
 * 窗口标题、位置、状态、在不在最前面、标题栏一带的按钮、页面标题、出错的说明
 */
function describePopout(ui) {
  if (!ui || ui.rounds == null) return '';
  const parts = [];
  const short = (v, n = 200) => String(v).slice(0, n);
  const n = (v) => Number(v) || 0;
  parts.push(`找了 ${n(ui.rounds)} 轮${ui.pressFails ? `，其中 ${n(ui.pressFails)} 轮找到了按钮、按的时候出错` : ''}`);
  parts.push(`名字对得上的按钮在屏幕上 ${n(ui.onscreen)} 个、不在屏幕上 ${n(ui.offscreen)} 个${ui.rects ? `（位置 ${short(ui.rects)}）` : ''}`);
  const title = fromB64(ui.winTitle).slice(0, 200);
  if (title) parts.push(`窗口标题：${title}`);
  if (ui.winRect) parts.push(`窗口位置 ${short(ui.winRect, 60)}${ui.winState ? `（${short(ui.winState, 20)}）` : ''}`);
  if (ui.fg != null) parts.push(ui.fg ? '窗口在最前面' : '窗口不在最前面');
  if (ui.top != null) parts.push(`标题栏一带的按钮：${fromB64(ui.top).slice(0, MAX_SEEN_LOG) || '（没有）'}`);
  if (ui.docs != null) {
    const count = ui.docCount != null ? `（${Number(ui.docCount) || 0} 个）` : '';
    parts.push(`页面标题${count}：${fromB64(ui.docs).slice(0, MAX_SEEN_LOG) || '（空）'}`);
  }
  const err = fromB64(ui.err).slice(0, 200);
  if (err) parts.push(`出错：${err}`);
  return parts.map((p) => '；' + p).join('');
}

/**
 * Claude 自己的日志（main.log）末尾里最近一次启动、和启动以后主窗口自己的页面（日志里的 shell page）的最后一条记录，
 * popout 卡在"更多选项"时写进日志；file 读不到、两样都没有时是空串。
 * 2026-12-19 那两次失败都落在"主窗口自己的页面没了进程"（03:15:27 lost its process）和"重新加载"（04:48:13 loading … again）
 * 之间，后来成功的几次都在重新加载以后（只是时间上对得上，没证实是原因，也没能把主窗口弄回那个状态再试）。
 * Claude 启动约 1 分钟后会结束这个页面的进程；收进托盘 4 分钟不会。这个页面在界面自动化里看不到，只能看日志。
 * 只读文件最后 SHELL_LOG_TAIL 字节
 */
function describeShellPage(file) {
  if (!file) return '';
  let text = '';
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, SHELL_LOG_TAIL);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      text = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
  let started = '';
  let shell = '';
  for (const line of text.split(/\r?\n/)) {
    const at = /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)/.exec(line);
    if (!at) continue;
    if (/\] Starting app\b/.test(line)) {
      started = at[1];
      shell = '';
    } else if (line.includes('[shell-page]')) {
      const what = /lost its process/.test(line) ? '进程没了' : /loading .*again/.test(line) ? '重新加载' : line.slice(line.indexOf('[shell-page]') + 13, line.indexOf('[shell-page]') + 113);
      shell = `${at[1]} ${what}`;
    }
  }
  if (!started && !shell) return '';
  return `Claude 日志里：${started ? `最近一次启动 ${started}，` : ''}主窗口自己的页面${shell ? `最后一条是 ${shell}` : '启动以后没有记录'}`;
}

/** 页面检查没通过时写进日志的说明：等了多久、页面上是什么 */
function describeCheck(check) {
  const what = check.reason === 'other' ? '页面停在别的会话上' : check.reason === 'loading' ? '页面一直没显示出内容' : `检查没完成（${check.code}）`;
  const seen = fromB64(check.seen);
  return `${what}${check.ms != null ? `，等了 ${secs(check.ms)} 秒` : ''}${check.seen != null ? `，页面标题：${seen || '（空）'}` : ''}`;
}

/**
 * 窗口能不能从控制端关。Claude 主窗口不行：Claude 设置里关了托盘图标时，关主窗口会退出整个 Claude，
 * 所有会话都停；开着托盘时关了也只是收进托盘，没有意义。
 * @param {{ title: string, className?: string }} w enumTargetWindows 列出的窗口
 */
function isClosable(w) {
  return !(APP_WINDOW_CLASSES.has(w.className) && isMainTitle(w.title));
}

class SessionError extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.code = code;
    /** 界面自动化卡在哪一步（menu、file、more-options……），没有时是空串 */
    this.step = detail || '';
  }
}

/**
 * @param {object} opts
 * @param {(msg: string) => void} opts.log
 * @param {object} opts.win32 被控端的 win32.js
 * @param {string[]} opts.targets 白名单进程名
 * @param {(url: string) => Promise<void>} opts.openUrl 打开 claude:// 链接（Electron 的 shell.openExternal）
 * @param {() => number} [opts.idleSeconds] 电脑多少秒没人操作了（Electron 的 powerMonitor.getSystemIdleTime），用来猜显示器是不是关着
 * @param {() => string|null} [opts.findDataDir] 测试时可以换掉
 * @param {(action: string, args: object) => Promise<object>} [opts.runUi] 点 Claude 界面：默认跑 claude-ui.ps1（Windows），
 *   macOS 上被控端传 mac-ui.js 的运行器进来；测试时也可以换掉
 * @param {number} [opts.uiRetryWaitMs] 菜单项没等到、重做一遍以前等多久（UI_RETRY_WAIT_MS），测试时改小
 * @param {number} [opts.newWindowWaitMs] 等新窗口出来多久（NEW_WINDOW_WAIT_MS），测试时改小
 * @param {() => string} [opts.claudeLogFile] Claude 自己的日志 main.log 的路径（describeShellPage 用），默认按 dialogwatch.js 的 findLogFile 找；测试时可以换掉
 * @param {{ afterArrange?: number, busyRetry?: number, lockedRetry?: number }} [opts.sidebarDelays] 收侧边栏后续的几个等待（毫秒），测试时改小
 */
function createSessions({
  log,
  win32,
  targets,
  openUrl,
  idleSeconds = () => 0,
  findDataDir = catalog.findDataDir,
  runUi: runUiOverride,
  uiRetryWaitMs = UI_RETRY_WAIT_MS,
  newWindowWaitMs = NEW_WINDOW_WAIT_MS,
  claudeLogFile,
  sidebarDelays = {},
}) {
  let busy = false;
  const sideDelay = {
    afterArrange: SIDEBAR_AFTER_ARRANGE_MS,
    busyRetry: SIDEBAR_BUSY_RETRY_MS,
    lockedRetry: SIDEBAR_LOCKED_RETRY_MS,
    ...sidebarDelays,
  };
  const logFile = () => {
    try {
      if (claudeLogFile) return claudeLogFile();
      const dir = findDataDir();
      return require('../dialogwatch').findLogFile(process.env, process.platform, dir ? [dir] : []);
    } catch {
      return '';
    }
  };

  function records() {
    const dir = findDataDir();
    if (!dir) return null;
    return catalog.loadRecords(dir);
  }

  /**
   * 给控制端的目录：{ available, groups } 或 { available: false, reason }
   * @param {(lineage: string[]) => string} [managedOwner] 托管是谁开的（managed.js 的 ownerOf）：给了就在会话上标出来，
   *   managed 是 'self'（自己开的）或 'parent'（跟着父会话），后一种带父会话的标题 managedBy
   */
  function list(managedOwner = () => '') {
    const r = records();
    if (!r || !r.account) return { available: false, reason: 'no-claude', groups: [] };
    const lineageOf = catalog.lineageOf(r.sessions);
    const mark = (s) => {
      const owner = managedOwner(lineageOf(s.id));
      if (!owner) return {};
      if (owner === s.id) return { managed: 'self' };
      return { managed: 'parent', managedBy: r.sessions.find((x) => x.id === owner)?.title || '' };
    };
    return { available: true, groups: catalog.buildGroups(r, mark) };
  }

  /** 会话和它的各级父会话的编号，从自己开始；桌面端没有这个会话时是空的 */
  function lineage(match) {
    const r = records();
    const s = r && r.sessions.find(match);
    return s ? catalog.lineageOf(r.sessions)(s.id) : [];
  }

  /** 新建环境时浏览电脑上的文件夹（dirs.js）：常用位置和"已经是哪些环境"要用 Claude 里已有的本地环境 */
  const dirs = dirsLib.createDirs({
    driveLetters: typeof win32.localDrives === 'function' ? () => win32.localDrives() : undefined,
    presets: () => {
      const r = records();
      return r ? r.presets.filter((p) => !p.kind || p.kind === 'local') : [];
    },
  });

  const claudeWindows = () => win32.enumTargetWindows(targets).filter((w) => APP_WINDOW_CLASSES.has(w.className));
  const findMain = () => claudeWindows().find((w) => isMainTitle(w.title) && !w.minimized) || null;
  /** 日志里列出当时所有 Claude 窗口：句柄「标题」、最小化、位置（查"认错了主窗口"用） */
  const describeWindows = () =>
    claudeWindows()
      .map((w) => `${w.hwnd}「${w.title}」${w.minimized ? '最小化' : ''}${w.rect ? ' ' + w.rect.join(',') : ''}`)
      .join('；');

  /**
   * 会话 s 已经开着的单独窗口：{ hwnd, title, byTitle }，没有返回 null。r 是 records() 读出来的记录。
   * Claude 的窗口记录（session-popouts.json）里有这个会话：按记录里的标题和会话标题认屏幕上的窗口。
   * 记录里没有：会话标题在全部会话里只有它一个用，也按标题认（byTitle 为真）。2026-12-04 Claude 18.35363
   * 把记录换了格式，被控端读出来是空的，点已经开着的会话每次都去让 Claude 再开一个窗口，Claude 不开，
   * 等满 10 秒报 no-window（docs/07 第 6 节）；按标题认，下次格式再变也不会这样。标题有重名的不按标题认，
   * 免得认成同名的另一个会话，那就还走让 Claude 开窗口的路。
   */
  function openWindowOf(r, s) {
    const pop = r.popouts.find((p) => p.sessionId === s.id);
    const unique = !!s.title && !r.sessions.some((x) => x.id !== s.id && x.title === s.title);
    if (!pop && !unique) return null;
    const names = new Set([pop && pop.title, s.title].filter(Boolean));
    const w = claudeWindows().find((x) => names.has(x.title) && !isMainTitle(x.title));
    return w ? { hwnd: w.hwnd, title: w.title, byTitle: !pop } : null;
  }

  async function waitFor(fn, ms, step = 200) {
    const deadline = Date.now() + ms;
    for (;;) {
      const v = fn();
      if (v) return v;
      if (Date.now() >= deadline) return null;
      await sleep(step);
    }
  }

  const runUi = runUiOverride || runUiScript;

  function runUiScript(action, args) {
    const argv = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, '-Action', action];
    for (const [k, v] of Object.entries(args)) argv.push('-' + k, String(v));
    return new Promise((resolve) => {
      execFile(POWERSHELL, argv, { timeout: UI_TIMEOUT_MS, windowsHide: true }, (err, stdout, stderr) => {
        const line = String(stdout || '').trim().split(/\r?\n/).pop() || '';
        try {
          const r = JSON.parse(line);
          if (r && typeof r.ok === 'boolean') return resolve(r);
        } catch {}
        log(`界面自动化（${action}）没有正常返回: ${err ? err.message : ''} ${String(stderr || '').trim().slice(0, 300)}`);
        resolve({ ok: false, code: err && err.killed ? 'timeout' : 'failed' });
      });
    });
  }

  /** 让 Claude 主窗口出来（必要时用链接），返回它的句柄 */
  async function showMain(url) {
    if (url) await openUrl(url);
    const main = await waitFor(findMain, MAIN_WAIT_MS);
    if (!main) throw new SessionError('no-main');
    return main.hwnd;
  }

  /**
   * 动 Claude 的窗口以前先叫醒显示器（注入一次鼠标微动）。打开、新建会话全程靠界面自动化，不发鼠标键盘，
   * 显示器关着时不会自己亮；而显示器关着时 Claude 复用的窗口不刷新画面，会被当成卡住。
   * 每次都动一下（亮着时没有影响）；电脑很久没人操作、显示器多半关着时，记一行日志并等一会儿。
   */
  async function wakeDisplay() {
    if (typeof win32.wakeDisplay !== 'function') return;
    let idle = 0;
    try {
      idle = Number(idleSeconds()) || 0;
    } catch {}
    const sent = win32.wakeDisplay();
    if (idle < IDLE_MAYBE_DISPLAY_OFF_S) return;
    log(`电脑有 ${Math.round(idle)} 秒没人操作，显示器可能关着，先动一下鼠标叫醒${sent ? '' : '（没注入成功）'}`);
    await sleep(WAKE_SETTLE_MS);
  }

  /** 不记日志、不等，只动一下鼠标 */
  function nudge() {
    if (typeof win32.wakeDisplay === 'function') win32.wakeDisplay();
  }

  /**
   * 对刚出来的会话窗口跑一步界面自动化（检查页面、选环境）：先动一下鼠标，等的时候隔一会儿再动一下。
   * 打开前叫醒的那一下不一定够：窗口是在那之后才显示出来的，实测对已经停住的窗口再动一下才恢复
   */
  async function runUiAwake(action, args) {
    nudge();
    const timer = setInterval(nudge, NUDGE_EVERY_MS);
    try {
      return await runUi(action, args);
    } finally {
      clearInterval(timer);
    }
  }

  async function exclusive(fn) {
    if (busy) return { ok: false, code: 'busy' };
    if (win32.isLocked()) return { ok: false, code: 'locked' };
    busy = true;
    try {
      await wakeDisplay();
      return await fn();
    } catch (err) {
      if (err instanceof SessionError) {
        // 写明是哪一步没做成（比如 ui-missing: menu）。2026-11-21 Claude 升级后新建会话失败，日志里只有"在电脑上新建会话"
        // 一行，看不出卡在哪个按钮上
        log(`没做成: ${err.message}`);
        // step 给自检用（selfcheck.js）；控制端只看 code
        return err.step ? { ok: false, code: err.code, step: err.step } : { ok: false, code: err.code };
      }
      log('打开会话出错: ' + (err && err.stack ? err.stack : err));
      return { ok: false, code: 'failed' };
    } finally {
      busy = false;
    }
  }

  /** 打开一个已有会话：{ ok, hwnd, title, created } 或 { ok: false, code } */
  async function open(sessionId) {
    if (typeof sessionId !== 'string' || !/^local_[A-Za-z0-9-]{1,64}$/.test(sessionId)) return { ok: false, code: 'not-found' };
    const r = records();
    const s = r && r.sessions.find((x) => x.id === sessionId);
    if (!s) return { ok: false, code: 'not-found' };
    const title = s.title;

    // 已经开成了单独窗口：直接用
    const w = openWindowOf(r, s);
    if (w) {
      if (w.byTitle) log(`会话「${title}」不在 Claude 的窗口记录里，按标题认出了开着的窗口（${w.hwnd}）`);
      return { ok: true, hwnd: w.hwnd, title: w.title, created: false };
    }
    if (!title) return { ok: false, code: 'no-title' };

    return exclusive(async () => {
      log(`在电脑上打开会话「${title}」`);
      const link = `claude://code/continue?session=${encodeURIComponent(sessionId)}`;
      // Claude 关掉的会话窗口不销毁，清空后藏进窗口池留着下次用。在池里藏了几分钟以上的窗口，显示器关着时拿出来
      // 不刷新画面：标题换成了新会话，页面（界面自动化读到的）还是它关掉以前的样子，动一下鼠标才恢复。
      // 所以 exclusive 里先叫醒显示器，等页面的时候也隔一会儿动一下（runUiAwake）。
      // 仍然发现窗口没显示这个会话，就关掉它重开；池里不止一个窗口时 Claude 会换一个，只有一个时还是拿回同一个。
      // 还不行就报 stuck（docs/07 第 6 节）
      let lastHwnd = null;
      for (let attempt = 1; ; attempt++) {
        const w = await popoutOnce(link, title);
        const check = await runUiAwake('checkdoc', { Hwnd: w.hwnd, Title: b64(title), TimeoutMs: STUCK_CHECK_MS, SettleMs: STUCK_SETTLE_MS });
        if (check.ok) {
          unwatchSidebar(w.hwnd); // Claude 复用了以前藏起来的窗口：现在是打开的已有会话，不收它的侧边栏
          log(`会话「${title}」的窗口（${w.hwnd}）${check.ms != null ? ` ${secs(check.ms)} 秒` : ''}显示出来了`);
          return { ok: true, hwnd: w.hwnd, title: w.title, created: true };
        }
        const same = w.hwnd === lastHwnd ? '，和上次是同一个窗口' : '';
        log(`Claude 给会话「${title}」开的窗口（${w.hwnd}${same}）没显示这个会话（第 ${attempt} 次）：${describeCheck(check)}。关掉它`);
        lastHwnd = w.hwnd;
        await runUi('close', { Hwnd: w.hwnd });
        await sleep(500);
        if (attempt >= 2) throw new SessionError('stuck');
      }
    });
  }

  /** 用链接让主窗口切到这个会话，按"更多选项 > 打开方式 > 新建窗口"，返回出现的会话窗口 */
  async function popoutOnce(link, title) {
    const before = new Set(claudeWindows().map((w) => w.hwnd));
    let main = await showMain(link);
    let ui = await runUi('popout', { Hwnd: main, Title: b64(title) });
    // "更多选项"按下去了，后面的菜单项没出来：多半是 Claude 刚启动、页面还在加载或被整个换掉（UI_RETRY_WAIT_MS 的说明）。
    // 重发一次链接再做（页面换过以后主窗口不一定还在这个会话上）。before 还用第一次以前取的，晚到的窗口也认得出来。
    // 卡在"更多选项"不重试：那多半是别的原因，每次还要等 10 秒
    for (let retry = 1; !ui.ok && ui.code === 'ui-missing' && POPOUT_RETRY_STEPS.has(ui.step) && retry <= UI_RETRY_MAX; retry++) {
      log(`打开会话「${title}」时没等到"${ui.step}"这一步的菜单项（Claude 可能刚启动、页面还在加载），${secs(uiRetryWaitMs)} 秒后重发链接再做一次（第 ${retry} 次重试）${describeMenus(ui)}`);
      await sleep(uiRetryWaitMs);
      main = await showMain(link);
      ui = await runUi('popout', { Hwnd: main, Title: b64(title) });
    }
    if (!ui.ok) {
      const menus = describeMenus(ui);
      const info = describePopout(ui);
      // 卡在"更多选项"（ui-missing）时连当时的 Claude 窗口一起记下：用的主窗口对不对、有没有别的标题像主窗口的窗口；
      // 再从 Claude 的日志里读主窗口自己的页面当时的状态（describeShellPage）
      let wins = '';
      if (ui.code === 'ui-missing') {
        const shell = describeShellPage(logFile());
        wins = `；用的主窗口 ${main}；当时的 Claude 窗口：${describeWindows()}${shell ? '；' + shell : ''}`;
      }
      if (menus || info || wins) log(`打开会话「${title}」没走通（${ui.code}${ui.step ? ': ' + ui.step : ''}）${info}${menus}${wins}`);
      throw new SessionError(ui.code || 'failed', ui.step);
    }
    const w = await waitFor(() => {
      const fresh = claudeWindows().filter((x) => !before.has(x.hwnd) && !isMainTitle(x.title));
      return fresh.find((x) => x.title === title) || fresh[0] || null;
    }, newWindowWaitMs);
    if (!w) throw new SessionError('no-window');
    return w;
  }

  /**
   * 在某个环境下新建会话（开在新窗口里）：{ ok, hwnd, title, envOk } 或 { ok: false, code }。
   * 新窗口是 Claude 的"新会话"输入框，用户在远程画面里发出第一句话，会话才真正建立。
   * 不用 Claude 主窗口：主窗口平时被平铺收在托盘里，用链接叫出来后实测只显示加载中的占位画面，远程看不到内容。
   */
  async function create(envId) {
    const r = records();
    const env = r && typeof envId === 'string' && r.presets.find((p) => p.id === envId);
    if (!env) return { ok: false, code: 'not-found' };

    return exclusive(async () => {
      log(`在电脑上新建会话（环境「${env.name}」）`);
      const w = await newSessionWindow();
      const pick = await runUiAwake('pickenv', { Hwnd: w.hwnd, EnvName: b64(env.name), TimeoutMs: ENV_BUTTON_WAIT_MS });
      if (!pick.ok) log(`没能自动选上环境「${env.name}」: ${pick.code} ${pick.step || ''}${describePick(pick)}`);
      // 选上了但不顺（环境按钮起初不在屏幕上、没找到环境下拉、下拉没收起来、下拉里没有认得的搜索框、
      // 入口起初叫"文件夹：…""仓库：…"、选了两次才选上）也记一笔，Claude 再改界面时好查
      else if (pick.scrolled || pick.menuLeft || pick.scope === 'window' || pick.level === 'submenu' || pick.searchBy || Number(pick.picks) > 1 || (pick.chipKind && pick.chipKind !== 'env')) {
        log(`选上了环境「${env.name}」${describePick(pick)}`);
      }
      await collapseSidebar(w.hwnd);
      const r = { ok: true, hwnd: w.hwnd, title: w.title, envOk: !!pick.ok, env: env.name };
      // 没选上时把原因带出去，给自检用（selfcheck.js）
      if (!pick.ok) r.envFail = `${pick.code || 'failed'}${pick.step ? ': ' + pick.step : ''}`;
      return r;
    });
  }

  // ---- 手机新建的窗口收侧边栏（用户 2026-12-20 选的"自动收起"：手机新建的窗口收一次，之后用户自己展开不管） ----
  //
  // 新会话窗口的侧边栏跟着窗口宽度自己展开收起：约 700 个 CSS 像素以上展开，以下收着。在展开着的时候收起一次，这个窗口
  // 就记住了，之后再变宽也不展开；收着的时候记不住（对收着的按钮调收起会报错，先展开再收起也不算），之后被挪宽照样展开。
  // 用户碰到的正是后一种：窗口开出来时排在窄的位置上、收着，后来平铺重排把它挪到宽的位置，才展开（2026-12-20）。
  // （收着时最小化再还原过的窗口，之后变宽也不再自己展开，2026-12-20 实测；这种窗口看的时候是收着的，留在名单里不碍事）
  // 所以新建出来的窗口记进名单（sidebarWatch），刚开出来时收一次（collapseSidebar），收成了就从名单里去掉；
  // 本来收着、或没收成的留在名单里，之后每次平铺重排完（afterArrange）看名单里还开着的、宽到会展开的窗口，展开着就收一次。
  // 不叫醒显示器（runUi，不用 runUiAwake）、不占 busy（手机上打开、新建会话不会因此回 busy），正在打开、新建时排到后面，
  // 锁屏时不做；每个窗口失败最多 SIDEBAR_MAX_FAILS 次。名单只在内存里，被控端重启就没了。
  // 平铺关着（暂停、RC_HOST_NO_TILER、Mac 版没有平铺）时没有 afterArrange，只有刚开出来时那一次（和刚开出来时补看的那一次）

  /** hwnd -> { fails }：手机新建的、侧边栏还没收过的窗口 */
  const sidebarWatch = new Map();
  let sidebarTimer = null;
  let sidebarChecking = false;

  async function runSidebar(hwnd) {
    try {
      return (await runUi('sidebar', { Hwnd: hwnd, TimeoutMs: SIDEBAR_WAIT_MS })) || { ok: false, code: 'failed' };
    } catch (err) {
      return { ok: false, code: 'failed', err: b64(err && err.message ? err.message : String(err)) };
    }
  }

  const sidebarFailText = (side) => {
    const err = fromB64(side.err).slice(0, 200);
    return `${side.code}${side.step ? ' ' + side.step : ''}${err ? '；出错：' + err : ''}`;
  };

  /** 记进名单；check 时过一会儿看一次（窗口可能刚被平铺挪过、Claude 还没跟着新宽度重画） */
  function watchSidebar(hwnd, fails = 0, check = true) {
    if (!sidebarWatch.has(hwnd) && sidebarWatch.size >= SIDEBAR_MAX_WATCH) sidebarWatch.delete(sidebarWatch.keys().next().value);
    sidebarWatch.set(hwnd, { fails });
    if (check) scheduleSidebarCheck(sideDelay.afterArrange);
  }

  /** 这个窗口不再管（打开会话用了它、手机上关了它） */
  function unwatchSidebar(hwnd) {
    sidebarWatch.delete(hwnd);
  }

  function scheduleSidebarCheck(ms) {
    if (!sidebarWatch.size) return;
    if (sidebarTimer) clearTimeout(sidebarTimer);
    sidebarTimer = setTimeout(() => {
      sidebarTimer = null;
      checkSidebars().catch((err) => log('收侧边栏出错: ' + (err && err.stack ? err.stack : err)));
    }, ms);
    if (sidebarTimer.unref) sidebarTimer.unref();
  }

  /** 平铺每次重排完调（main.js 接 tiler.onArranged）：名单里有窗口就过一会儿去看 */
  function afterArrange() {
    scheduleSidebarCheck(sideDelay.afterArrange);
  }

  /** 窗口按 CSS 像素算有多宽：物理宽度除以缩放（取不到缩放当 100%） */
  function cssWidth(w) {
    let dpi = 96;
    try {
      if (typeof win32.windowDpi === 'function') dpi = Number(win32.windowDpi(w.hwnd)) || 96;
    } catch {}
    return (Number(w.width) || 0) / (dpi / 96);
  }

  async function checkSidebars() {
    if (!sidebarWatch.size) return;
    if (sidebarChecking) return scheduleSidebarCheck(sideDelay.busyRetry);
    if (busy) return scheduleSidebarCheck(sideDelay.busyRetry); // 正在打开、新建会话：不和它抢窗口，排到后面
    if (win32.isLocked()) return scheduleSidebarCheck(sideDelay.lockedRetry);
    sidebarChecking = true;
    try {
      const shown = new Map(claudeWindows().map((w) => [w.hwnd, w]));
      for (const [hwnd, st] of [...sidebarWatch]) {
        if (!sidebarWatch.has(hwnd)) continue;
        const w = shown.get(hwnd);
        // 关了、藏了（Claude 把关掉的会话窗口藏起来留着复用）：不再管
        if (!w || isMainTitle(w.title)) {
          sidebarWatch.delete(hwnd);
          continue;
        }
        if (w.minimized || cssWidth(w) < SIDEBAR_MIN_CSS_WIDTH) continue;
        if (busy) {
          scheduleSidebarCheck(sideDelay.busyRetry); // 看到一半手机上开始打开、新建会话了：剩下的排到后面
          break;
        }
        const side = await runSidebar(hwnd);
        if (!sidebarWatch.has(hwnd)) continue;
        if (side.code === 'bad-args') sidebarWatch.delete(hwnd);
        else if (side.ok && side.collapsed) {
          sidebarWatch.delete(hwnd);
          log(`手机新建的会话窗口（${hwnd}）被挪到宽的位置以后侧边栏展开了，收起来了`);
        } else if (!side.ok) {
          st.fails += 1;
          if (st.fails >= SIDEBAR_MAX_FAILS) {
            sidebarWatch.delete(hwnd);
            log(`手机新建的会话窗口（${hwnd}）的侧边栏 ${st.fails} 次都没能收起来，不再管: ${sidebarFailText(side)}`);
          }
        }
        // 本来就收着（already）：留在名单里，之后被挪宽、展开了再收
      }
    } finally {
      sidebarChecking = false;
    }
  }

  /**
   * 手机新建的会话窗口刚开出来时，侧边栏展开着就收起来一次（claude-ui.ps1 的 sidebar）。放在选完环境以后做，不影响找环境按钮。
   * 收成了就算收过了；本来收着、没收成的记进名单，之后平铺把它挪宽时再收（上面那段）。没收起来不影响新建的结果，只记一行；
   * macOS 的 mac-ui.js 不认这个动作（回 bad-args），什么也不记
   */
  async function collapseSidebar(hwnd) {
    const side = await runSidebar(hwnd);
    if (side.code === 'bad-args') return;
    if (side.ok && side.collapsed) {
      log(`新会话窗口（${hwnd}）的侧边栏展开着，收起来了`);
      return;
    }
    if (!side.ok) log(`新会话窗口（${hwnd}）的侧边栏没能收起来: ${sidebarFailText(side)}`);
    watchSidebar(hwnd, side.ok ? 0 : 1);
  }

  /**
   * 新建一个本地环境，并在它下面新建会话（协议文档 2.9 的 new-env，说明见 docs/07 第 9 节）：
   * { ok, hwnd, title, envOk, trustPending, env } 或 { ok: false, code }。
   * 和 create 一样先开一个"新会话"窗口，再在它的环境菜单里按"新建环境"、选文件夹、按"创建环境"。
   * 目录没信任过时 Claude 会问"信任此工作区？"：trust 为 true（用户在手机上确认过）就替用户按"信任工作区"，
   * 否则留给用户在画面里按（trustPending）。环境没建成时窗口照样给控制端（envOk 为 false），用户在画面里接着弄。
   * @param {string} folder 电脑上的目录（要已经存在）
   * @param {string} [name] 环境名，默认是目录名
   * @param {boolean} [trust]
   */
  async function createEnv(folder, name, trust) {
    const dir = dirsLib.normalize(folder);
    if (!dir || dir.length <= 3) return { ok: false, code: 'bad-folder' };
    try {
      if (!fs.statSync(dir).isDirectory()) return { ok: false, code: 'bad-folder' };
    } catch {
      return { ok: false, code: 'not-found' };
    }
    const envName = (typeof name === 'string' && name.trim() ? name.trim() : path.win32.basename(dir)).slice(0, MAX_ENV_NAME);
    if (/[\x00-\x1f]/.test(envName)) return { ok: false, code: 'bad-name' };
    const r = records();
    if (!r || !r.account) return { ok: false, code: 'no-claude' };
    if (r.presets.some((p) => p.name.toLowerCase() === envName.toLowerCase())) return { ok: false, code: 'name-taken' };

    return exclusive(async () => {
      log(`在电脑上新建环境「${envName}」（${dir}${trust ? '，用户已确认信任' : ''}）并新建会话`);
      const w = await newSessionWindow();
      const ui = await runUiAwake('newenv', { Hwnd: w.hwnd, Folder: b64(dir), EnvName: b64(envName), Trust: trust ? 1 : 0, TimeoutMs: 10000 });
      if (!ui.ok) log(`没能自动建好环境「${envName}」: ${ui.code} ${ui.step || ''}${describePick(ui)}`);
      else if (ui.trustPending) log(`环境「${envName}」要用户在画面里点"信任工作区"`);
      else log(`环境「${envName}」已建好${ui.trusted ? '（替用户点了"信任工作区"）' : ''}`);
      // 新建环境的窗口也是手机新建的，侧边栏一样收一次。框还开着（等用户点"信任工作区"，或没建成、"新建环境"框留在画面里）时
      // 现在不动它，只记进名单，等之后平铺重排时再看
      if (ui.ok && !ui.trustPending) await collapseSidebar(w.hwnd);
      else watchSidebar(w.hwnd, 0, false);
      const out = { ok: true, hwnd: w.hwnd, title: w.title, envOk: !!ui.ok && !ui.trustPending, trustPending: !!ui.trustPending, env: envName };
      if (!ui.ok) out.envFail = `${ui.code || 'failed'}${ui.step ? ': ' + ui.step : ''}`;
      return out;
    });
  }

  /**
   * 让主窗口出来、按"菜单 > 文件 > 新建窗口"（旧版"在新窗口中新建会话"），等新的会话窗口出来（create、createEnv 共用，在 exclusive 里调）。
   * 菜单重试完还是没走通（ui-missing）时，发 NEW_WINDOW_LINK 让 Claude 自己开新窗口，出来了照样用
   */
  async function newSessionWindow() {
    const before = new Set(claudeWindows().map((w) => w.hwnd));
    // 主窗口平时被平铺收在托盘里，界面自动化看不到藏起来的窗口，先用链接让它出来
    const shown = findMain();
    let main = shown ? shown.hwnd : await showMain(NEW_LINK);
    let ui = await runUi('newwin', { Hwnd: main });
    /** newwin 已经做了几次 */
    let tries = 1;
    if (!ui.ok && shown && ui.code === 'ui-missing' && ui.step === 'menu') {
      // 屏幕上本来就有一个标题像主窗口的窗口，所以没发链接，可在它里面找不到"菜单"按钮：
      // 2026-11-22 04:57 连着两次新建都这样失败，Claude 的日志里那两次都没收到链接；一分钟后打开会话
      // （那条路每次都发链接）却是好的。那个窗口要么不是主窗口，要么是主窗口但画面停住了。
      // 发链接让真正的主窗口出来再试一次，并把当时有哪些窗口记下来
      log(`在标题像主窗口的窗口（${main}）里没找到"菜单"按钮，用链接把主窗口叫出来再试一次。当时的窗口：${describeWindows()}`);
      await openUrl(NEW_LINK);
      const failed = main;
      const other = await waitFor(() => claudeWindows().find((w) => isMainTitle(w.title) && !w.minimized && w.hwnd !== failed) || null, MAIN_RETRY_WAIT_MS);
      if (other) {
        main = other.hwnd;
        log(`这次用另一个标题像主窗口的窗口（${main}）`);
      } else {
        main = await showMain();
      }
      ui = await runUi('newwin', { Hwnd: main });
      tries++;
    }
    // "菜单"按下去了，后面的"文件""在新窗口中新建会话"没出来：多半是 Claude 刚启动、页面还在加载或被整个换掉
    // （UI_RETRY_WAIT_MS 的说明），隔一会儿整个再做一次。上面那段"菜单"的重试也算在次数里，newwin 一共最多做 1 + UI_RETRY_MAX 次
    while (!ui.ok && ui.code === 'ui-missing' && NEWWIN_RETRY_STEPS.has(ui.step) && tries <= UI_RETRY_MAX) {
      log(`新建会话时没等到"${ui.step}"这一步的菜单项（Claude 可能刚启动、页面还在加载），${secs(uiRetryWaitMs)} 秒后再做一次（第 ${tries} 次重试）${describeMenus(ui)}`);
      await sleep(uiRetryWaitMs);
      const again = findMain();
      if (again) main = again.hwnd;
      ui = await runUi('newwin', { Hwnd: main });
      tries++;
    }
    const fresh = () => claudeWindows().find((x) => !before.has(x.hwnd) && x.hwnd !== main) || null;
    if (!ui.ok && ui.code === 'ui-missing') {
      // 菜单重试完还是没走通（Claude 又改了菜单、主窗口停在聊天页面上"文件"里没有那一项……）：改用链接
      log(`新建会话时菜单没走通（ui-missing: ${ui.step || ''}）${describeMenus(ui)}。改用链接 ${NEW_WINDOW_LINK} 让 Claude 开新窗口`);
      await openUrl(NEW_WINDOW_LINK);
      // 链接开出的是标题为"新会话"的窗口；标题像主窗口的新窗口是主窗口那一类（比如链接把 Claude 启动了），不算
      const w = await waitFor(() => claudeWindows().find((x) => !before.has(x.hwnd) && x.hwnd !== main && !isMainTitle(x.title)) || null, newWindowWaitMs);
      if (w) {
        log(`链接开出了新窗口（${w.hwnd}「${w.title}」）`);
        return w;
      }
      log(`链接也没开出新窗口`);
    }
    if (!ui.ok) throw new SessionError(ui.code || 'failed', ui.step);
    if (ui.via) log(`按了"文件"菜单里的${ui.via === 'new-window' ? '"新建窗口"' : '"在新窗口中新建会话"'}`);
    const w = await waitFor(fresh, newWindowWaitMs);
    if (!w) throw new SessionError('no-window');
    return w;
  }

  /**
   * 关掉一个窗口（协议文档 2.8）：{ ok: true, title } 或 { ok: false, code }。
   * 发 WM_CLOSE，效果和点窗口的 × 一样，等窗口从屏幕上消失。Claude 的会话窗口不会销毁，只是藏起来留着下次
   * "在新窗口打开"时用（句柄不变），所以控制端给了标题就核对：手机上的列表旧了、这个句柄已经换成别的会话时不关。
   * @param {number} hwnd
   * @param {string|null} [title] 控制端以为这个窗口是什么标题
   */
  async function closeWindow(hwnd, title = null) {
    hwnd = Number(hwnd);
    if (!Number.isSafeInteger(hwnd) || hwnd <= 0) return { ok: false, code: 'gone' };
    const w = win32.enumTargetWindows(targets).find((x) => x.hwnd === hwnd);
    if (!w) return { ok: false, code: 'gone' };
    if (!isClosable(w)) return { ok: false, code: 'not-closable' };
    if (typeof title === 'string' && title && title !== w.title) return { ok: false, code: 'changed' };
    log(`关闭窗口「${w.title}」`);
    if (!win32.postClose(hwnd)) return { ok: false, code: 'failed' };
    unwatchSidebar(hwnd);
    const gone = await waitFor(() => !win32.isTargetWindow(hwnd, targets), CLOSE_WAIT_MS, 50);
    if (!gone) {
      log(`窗口「${w.title}」发了关闭后 ${CLOSE_WAIT_MS / 1000} 秒还在`);
      return { ok: false, code: 'still-open' };
    }
    return { ok: true, title: w.title };
  }

  /** Claude Code 的会话编号（钩子里的 session_id）对应的桌面端会话标题，没找到返回空串 */
  function titleForCli(cliSessionId) {
    if (!cliSessionId) return '';
    const r = records();
    const s = r && r.sessions.find((x) => x.cli === cliSessionId);
    return s ? s.title : '';
  }

  /**
   * 替用户按会话里桌面端自己弹的确认框（"允许 Claude 在 xxx 上执行 JavaScript？"）：{ ok } 或 { ok: false, code, step }。
   * 会话没有单独的窗口就先开一个（框只画在显示这个会话的窗口里）。expect 是框里应该出现的网站名，
   * 对不上不按（code 为 mismatch）。只表示按钮按下去了；框是不是真的有了结果，调用方看桌面端的日志（dialogwatch.js）。
   * @param {string} sessionId 桌面端的会话编号（local_…）
   * @param {'allow' | 'deny' | 'always'} choice 允许一次、拒绝、始终允许（只有第一次打开网站的那种框有，别的框回 ui-missing）
   * @param {string} [expect]
   */
  async function answerDialog(sessionId, choice, expect = '') {
    if (!DIALOG_CHOICES[choice]) return { ok: false, code: 'bad-args' };
    const opened = await open(sessionId);
    if (!opened.ok) return opened;
    if (busy) return { ok: false, code: 'busy' };
    busy = true;
    try {
      nudge();
      const args = { Hwnd: opened.hwnd, Choice: choice, TimeoutMs: opened.created ? DIALOG_WAIT_NEW_MS : DIALOG_WAIT_MS };
      if (expect) args.Expect = b64(expect);
      const r = await runUi('dialog', args);
      if (r.ok) {
        const how = `${r.menu ? '展开"更多允许选项"按的，' : ''}按之前焦点${r.focused ? '已经' : '不'}在按钮上`;
        log(`替手机按了「${opened.title}」里确认框的"${DIALOG_CHOICES[choice]}"（${how}）`);
      } else {
        // 失败时脚本会把看到的东西带回来（框里的文字，或者下拉里有哪几项），写进日志好查
        const seen = fromB64(r.seen).slice(0, 200);
        log(`没按成「${opened.title}」里的确认框：${r.code}${r.step ? ': ' + r.step : ''}${seen ? `（看到的是：${seen}）` : ''}`);
      }
      return r.ok ? { ok: true } : { ok: false, code: r.code || 'failed', ...(r.step ? { step: r.step } : {}) };
    } finally {
      busy = false;
    }
  }

  /** 会话记录里的一张"建议的任务"卡片（catalog.js 的 readProposal），没有返回 null */
  function proposal(sessionId, taskId) {
    return catalog.readProposal(findDataDir(), sessionId, taskId);
  }

  /**
   * 替用户按会话里"建议的任务"卡片上的按钮（sidecards.js）：{ ok } 或 { ok: false, code, step }。
   * 和 answerDialog 一样，会话没有单独的窗口就先开一个；只表示按钮按下去了，有没有启动看 proposal()。
   * @param {string} sessionId 桌面端的会话编号（local_…）
   * @param {'start' | 'here' | 'dismiss'} choice 开始会话、在此处操作、忽略
   * @param {string} title 卡片的标题，靠它认是哪一张
   */
  async function answerCard(sessionId, choice, title) {
    const opened = await open(sessionId);
    if (!opened.ok) return opened;
    if (busy) return { ok: false, code: 'busy' };
    busy = true;
    try {
      nudge();
      const r = await runUi('sidecard', {
        Hwnd: opened.hwnd,
        Title: b64(title),
        Choice: choice,
        TimeoutMs: CARD_WAIT_MS,
      });
      if (r.ok) log(`替手机按了「${opened.title}」里卡片「${title}」的"${CARD_CHOICES[choice]}"${r.paged ? '（往上翻着找到的）' : ''}`);
      else log(`没按成「${opened.title}」里卡片「${title}」的"${CARD_CHOICES[choice]}"：${r.code}${r.step ? ': ' + r.step : ''}${r.err ? '，' + fromB64(r.err) : ''}`);
      return r.ok ? { ok: true } : { ok: false, code: r.code || 'failed', ...(r.step ? { step: r.step } : {}) };
    } finally {
      busy = false;
    }
  }

  /** 这个会话已经开着的单独窗口（不开新的）：{ hwnd, title }，没有返回 null */
  function windowOf(sessionId) {
    const r = records();
    const s = r && r.sessions.find((x) => x.id === sessionId);
    const w = s ? openWindowOf(r, s) : null;
    return w ? { hwnd: w.hwnd, title: w.title } : null;
  }

  /**
   * 只看不按：会话已经开着的窗口里，那个确认框上写的是什么。{ ok, text, menu } 或 { ok: false, code }；
   * 不为它开新窗口，没有窗口回 no-window。第一次打开某个网站的框，桌面端日志里没有网址，提醒手机之前靠它读出来。
   * menu 为真表示"允许一次"收在"更多允许选项"的下拉里；always 为真表示框上有"始终允许"按钮。
   */
  async function peekDialog(sessionId) {
    const w = windowOf(sessionId);
    if (!w) return { ok: false, code: 'no-window' };
    const r = await runUi('dialog', { Hwnd: w.hwnd, Choice: 'allow', Probe: 1, TimeoutMs: PEEK_WAIT_MS });
    return r.ok
      ? { ok: true, text: fromB64(r.seen), menu: r.menu === true, always: r.always === true }
      : { ok: false, code: r.code || 'failed' };
  }

  /** 桌面端的会话编号（local_…）对应的 Claude Code 会话编号和标题，没找到两项都是空串 */
  function infoForLocal(localId) {
    if (!localId) return { cli: '', title: '' };
    const r = records();
    const s = r && r.sessions.find((x) => x.id === localId);
    return s ? { cli: s.cli, title: s.title } : { cli: '', title: '' };
  }

  return {
    list,
    dirs,
    open,
    create,
    createEnv,
    closeWindow,
    titleForCli,
    /** 桌面端的会话编号（local_…）-> 它和各级父会话的编号 */
    lineageOf: (localId) => lineage((x) => x.id === localId),
    /** Claude Code 的会话编号 -> 它和各级父会话的桌面端编号 */
    lineageForCli: (cli) => lineage((x) => x.cli === cli),
    infoForLocal,
    answerDialog,
    peekDialog,
    proposal,
    answerCard,
    afterArrange,
    get busy() {
      return busy;
    },
    /** 手机新建、侧边栏还没收过的窗口句柄（查问题、测试用） */
    get sidebarWatching() {
      return [...sidebarWatch.keys()];
    },
  };
}

module.exports = { createSessions, isClosable, SessionError, describeCheck, describePick, describePopout, describeShellPage };
