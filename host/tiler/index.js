'use strict';
/**
 * 会话窗口自动平铺（从 Python 版 claude_tiler.py 移植，跑在 RemoteClaude 被控端的 Electron 主进程里）
 *
 * 监听 Claude 会话和已核验的 Codex 独立窗口的显示 / 隐藏 / 销毁、最小化 / 还原、前台切换，把会话窗口左右并排铺到显示器上：
 * 每屏最多 N 个（默认 3），每个固定占 1/N 宽，先铺满一个屏再放下一个屏。
 *
 *   const { createTiler } = require('./tiler');
 *   const tiler = createTiler({ log: (m) => console.log('[平铺] ' + m) });
 *   tiler.start();
 *
 * 线程：WinEvent 钩子用 WINEVENT_OUTOFCONTEXT，回调由调用 SetWinEventHook 的线程在取消息时收到。
 * Electron 主线程本身就在跑 Win32 消息循环，所以回调直接在主线程上进来，不需要另开线程。
 * 回调里只记状态、定计时器，真正的重排放到计时器里做（和 Python 版一样）。
 * Python 版用 SetTimer 做的延时重排 / 提到最前 / 复查，这里都换成 setTimeout；
 * Python 版摆窗口时 time.sleep 等窗口反应，这里换成 await，不卡主线程。
 *
 * 托盘图标、单实例、命令行、快捷键注册都由被控端负责，这里不管。
 */
const fs = require('fs');
const path = require('path');
const win = require('./win');
const { Config, ensureConfig, defaultConfigPath, defaultLogPath, writeConfigValue } = require('./config');
const {
  checkMonitorOrder,
  monitorOrderText,
  monitorOrderChoices,
  orderMonitors,
  planLayout,
  describePlan,
  monitorLabel,
  shortTitle,
  skipReason,
  formatRect,
  hotkeyToAccelerator,
  Tracker,
} = require('./layout');

const { C } = win;
const TRAY_HOST_CLASS = 'Electron_NotifyIconHostWindow'; // Electron 托盘图标的宿主窗口
const LOG_MAX_BYTES = 512 * 1024;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- 日志

function pad2(n) {
  return String(n).padStart(2, '0');
}

function timestamp() {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/** 追加一行到日志文件，超过 512KB 就把旧的改名成 .1（和 Python 版 RotatingFileHandler 一样只留一份旧的） */
function appendLogLine(file, level, msg) {
  try {
    try {
      if (fs.statSync(file).size > LOG_MAX_BYTES) {
        fs.rmSync(file + '.1', { force: true });
        fs.renameSync(file, file + '.1');
      }
    } catch {
      // 文件还不存在，或者被别的进程占着改不了名，下次再说
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${timestamp()} ${level} ${msg}\n`, 'utf8');
  } catch {
    // 写日志失败不能影响平铺
  }
}

function makeLogger(log, file) {
  const write = (level, msg) => {
    if (log) {
      const prefix = level === 'INFO' ? '' : level === 'WARNING' ? '警告：' : '错误：';
      try {
        log(prefix + msg);
      } catch {
        // 调用方的日志函数出错不影响平铺
      }
    }
    if (file) appendLogLine(file, level, msg);
  };
  return {
    info: (msg) => write('INFO', msg),
    warn: (msg) => write('WARNING', msg),
    error: (msg, err) => write('ERROR', err ? `${msg}：${(err && err.stack) || err}` : msg),
  };
}

// ---------------------------------------------------------------- Claude 托盘设置

/**
 * Claude 设置里明确关掉了托盘图标（menuBarEnabled=false）时返回 true。
 * Claude 主窗口的关闭逻辑：托盘图标开着时只是藏到托盘；关掉了托盘图标时，关闭主窗口会让 Claude 整个退出。
 * running 是正在运行的 Claude 用的数据目录（../claudehomes.js），平常的几个位置也都看。
 */
function claudeTrayDisabled(running) {
  const local = process.env.LOCALAPPDATA || '';
  const dirs = [...running, path.join(process.env.APPDATA || '', 'Claude')];
  const bases = [
    [path.join(local, 'Claude-Data'), ''],
    [path.join(local, 'Packages'), path.join('LocalCache', 'Roaming', 'Claude')],
  ];
  for (const [base, sub] of bases) {
    try {
      for (const d of fs.readdirSync(base)) {
        if (d.toLowerCase().startsWith('claude')) dirs.push(sub ? path.join(base, d, sub) : path.join(base, d));
      }
    } catch {
      // 目录不存在
    }
  }
  for (const d of dirs) {
    for (const name of ['claude_desktop_config.json', 'config.json']) {
      try {
        if (/"menuBarEnabled"\s*:\s*false/.test(fs.readFileSync(path.join(d, name), 'utf8'))) return true;
      } catch {
        // 文件不存在
      }
    }
  }
  return false;
}

// ---------------------------------------------------------------- 引擎

/**
 * 创建平铺引擎。
 * @param {object} [opts]
 * @param {(msg: string) => void} [opts.log] 日志函数；警告和错误会带上“警告：”“错误：”前缀
 * @param {boolean} [opts.dryRun=false] 演练模式：照常算排列计划、写日志，但绝不移动、缩放、显示、隐藏、关闭任何窗口，也不改窗口的前后顺序
 * @param {boolean|string} [opts.logFile=true] 另外写一份日志文件：true 写到配置目录下的 tiler.log，字符串是自定义路径，false 不写
 * @param {() => string[]} [opts.claudeDataDirs] 正在运行的 Claude 用的数据目录，看它的设置里托盘图标关没关
 * @param {(hwnd: number, pid: number) => boolean} [opts.isCodexPopout] 被控端确认此窗口仍是 Codex 独立会话
 * @param {() => Promise<unknown> | null} [opts.pendingCodexRestore] 启动时正在核验旧独立窗口，没有待核验的窗口时返回 null
 * @param {(hwnd: number, pid: number) => unknown} [opts.onCodexShown] 异步通知待核验的 Codex 窗口；核验后由被控端调用 codexOpened
 * @param {(hwnd: number) => unknown} [opts.onCodexDestroyed] 销毁时释放可能的 Codex 缓存，句柄此时已不能用来查进程
 * @param {(windows: Array<{hwnd: number, pid: number}>) => unknown} [opts.onCodexArranged] 实际落位的 Codex 独立窗口
 * @param {string} [opts.configPath] 配置文件路径，默认 %USERPROFILE%\.claude-window-tiler\config.toml
 */
function createTiler(opts = {}) {
  const dryRun = !!opts.dryRun;
  const claudeDataDirs = opts.claudeDataDirs || (() => []);
  const logPath = opts.logFile === false ? '' : typeof opts.logFile === 'string' ? opts.logFile : defaultLogPath();
  const L = makeLogger(opts.log === undefined ? (m) => console.log(`[平铺] ${m}`) : opts.log, logPath);

  const usingDefaultConfig = !opts.configPath;
  const configPath = opts.configPath || defaultConfigPath();
  if (usingDefaultConfig && ensureConfig(configPath)) L.info(`已从模板生成配置文件：${configPath}`);
  win.ensureDpiAware();
  const cfg = new Config(configPath, L);

  const tracker = new Tracker({ isWindow: win.isWindow, getTitle: win.getTitle, windowRect: win.windowRect });

  let paused = !cfg.data.auto_arrange;
  const newWindows = new Map(); // hwnd -> 窗口（Map 保持出现顺序）
  const codexShows = new Map(); // 同一窗口一次显示期间只发起一次核验
  const pausedCodex = new Map(); // 暂停期间新开、或落位时暂停而未通知的独立窗口
  let lastPlan = [];
  let placed = new Set();
  let verifyTargets = new Map(); // hwnd -> { win, rect, due }，每个新窗只复查一次
  let retryCount = 0;
  let pendingReason = '';
  let raiseReason = '';
  let hooks = [];
  let winEventCb = null;
  let unregisterTimer = null;
  const timers = { arrange: null, verify: null, raise: null, displays: null };
  let ignoreUntil = 0;
  let holdUntil = 0; // 被控端在挪开管理员窗口（hold()）：这之前的最小化、还原都不理
  let busy = false; // 正在摆窗口（中间会 await），这期间到点的重排等它摆完再做
  let rerun = false;
  let restoring = null; // 本次启动的旧窗核验结束前，合并重排和提到最前的请求
  let lastRestore = null;
  let manualRaisePending = false; // 和重排一起等待的手动提到最前，暂停不能取消
  let epoch = 0; // 每次 stop() 加一：stop 之前开始、stop 之后才摆完的重排，不再接着提到最前、收主窗口、定复查
  const waiters = []; // arrange() 返回的 Promise 等着的
  const listeners = new Set();
  const arrangedListeners = new Set(); // onArranged 的回调
  const hk = { raw: undefined, acc: '' };
  const stats = { events: 0, claudeEvents: 0, arranges: 0, raises: 0, startedAt: 0 };

  // ---- 会改动窗口的操作：演练模式下一律不做 ----
  const act = {
    setWindowPos: (...a) => (dryRun ? false : win.setWindowPos(...a)),
    showWindow: (...a) => (dryRun ? false : win.showWindow(...a)),
    showWindowAsync: (...a) => (dryRun ? false : win.showWindowAsync(...a)),
    postMessage: (...a) => (dryRun ? false : win.postMessage(...a)),
  };
  const tag = dryRun ? '（演练）' : '';

  function emit(evt) {
    for (const cb of listeners) {
      try {
        cb(evt);
      } catch (err) {
        L.error('onChange 回调出错', err);
      }
    }
  }

  // ---- 窗口 / 显示器信息 ----

  function getMonitors(order) {
    return orderMonitors(win.enumMonitors(), order);
  }

  /** 窗口中心点所在的显示器（monitors 里的下标） */
  function monitorOf(frame, monitors) {
    const h = win.monitorFromPoint(Math.floor((frame[0] + frame[2]) / 2), Math.floor((frame[1] + frame[3]) / 2));
    const i = monitors.findIndex((m) => m.handle === h);
    return i < 0 ? null : i;
  }

  /**
   * 主窗口、会话窗口这样的正经窗口：带标题栏（菜单、提示框、托盘等没有），能激活。
   * Claude 自己藏着一个不能激活的小窗口，标题也叫"Claude"；主窗口最小化时面积比它还小，会把它认成主窗口（docs/05 的 2.85）。
   */
  function isAppWindow(hwnd) {
    const style = win.getStyle(hwnd);
    return !(style & C.WS_CHILD) && (style & C.WS_CAPTION) === C.WS_CAPTION && !(win.getExStyle(hwnd) & C.WS_EX_NOACTIVATE);
  }

  function verifiedPopout(hwnd, pid) {
    try {
      return opts.isCodexPopout?.(hwnd, pid) === true;
    } catch {
      return false;
    }
  }

  async function notifyCodex(name, ...args) {
    try {
      await opts[name](...args);
    } catch (err) {
      L.error(`${name} 回调出错`, err);
    }
  }

  // 进程名只用于分流。即使用户把 ChatGPT.exe 加进 process_names，也不能让主窗口混进 Claude 的识别和收起逻辑。
  function candidate(c, hwnd, { onlyPid, refreshed, onUnverified } = {}) {
    if (!c.window_classes.includes(win.getClass(hwnd))) return null;
    const { pid, tid } = win.getPidTid(hwnd);
    if (!pid || (onlyPid != null && pid !== onlyPid)) return null;
    const name = win.processName(pid, !!refreshed && !refreshed.has(pid));
    refreshed?.add(pid);
    const codex = name === 'chatgpt.exe' || name === 'codex.exe';
    if (codex) {
      if (win.getExStyle(hwnd) & C.WS_EX_NOACTIVATE) return null;
      if (!verifiedPopout(hwnd, pid)) {
        onUnverified?.(hwnd, pid);
        return null;
      }
    } else if (!c.process_names.includes(name) || !isAppWindow(hwnd)) return null;
    return { hwnd, pid, tid, codex };
  }

  function candidatesOf(c, pid) {
    const list = [];
    for (const hwnd of win.enumTopWindows()) {
      const w = candidate(c, hwnd, { onlyPid: pid });
      if (w && !w.codex) list.push([hwnd, win.getTitle(hwnd)]);
    }
    return list;
  }

  /** 这个 Claude 进程有没有托盘图标 */
  function hasTrayHost(pid) {
    return win.enumTopWindows().some((h) => win.getClass(h) === TRAY_HOST_CLASS && win.getPidTid(h).pid === pid);
  }

  /** 两种会话共用布局规则。只有 Claude 需要按进程和标题区分主窗口。 */
  function collectWindows(c, stationary) {
    const byPid = new Map();
    const refreshed = new Set(); // 每次收集窗口时，每个进程重新查一次，避免把复用 Claude 进程号的主窗口排进去
    const onUnverified = stationary && ((hwnd, pid) => {
      if (!win.isWindowVisible(hwnd) || win.isIconic(hwnd) || win.isZoomed(hwnd) || win.isCloaked(hwnd) ||
          win.getOwner(hwnd) || (win.getExStyle(hwnd) & C.WS_EX_TOOLWINDOW)) return;
      stationary.push({ pid, frame: win.frameRect(hwnd) });
    });
    for (const hwnd of win.enumTopWindows()) {
      const w = candidate(c, hwnd, { refreshed, onUnverified });
      if (!w) continue;
      if (!byPid.has(w.pid)) byPid.set(w.pid, []);
      byPid.get(w.pid).push({ ...w, title: win.getTitle(hwnd), frame: win.frameRect(hwnd), skip: null });
    }
    const result = [];
    for (const [pid, list] of byPid) {
      const main = list[0].codex ? null : tracker.mainOf(pid, list.map((w) => [w.hwnd, w.title]));
      for (const w of list) {
        w.skip = skipReason(c, w, {
          visible: () => win.isWindowVisible(w.hwnd),
          cloaked: () => win.isCloaked(w.hwnd),
          toolWindow: () => (win.getExStyle(w.hwnd) & C.WS_EX_TOOLWINDOW) !== 0,
          owned: () => win.getOwner(w.hwnd) !== 0,
          isMain: w.hwnd === main,
          iconic: () => win.isIconic(w.hwnd),
          zoomed: () => win.isZoomed(w.hwnd),
          hung: () => win.isHungAppWindow(w.hwnd),
        });
        result.push(w);
      }
    }
    return result;
  }

  // ---- 摆放 ----

  const offBy = (hwnd, target, tol = 3) => win.frameRect(hwnd).some((v, i) => Math.abs(v - target[i]) > tol);

  // 还原、跨屏校正和复查之间会等待，期间可能关闭共享、销毁窗口或复用句柄。
  function stillTarget(w) {
    return win.isWindow(w.hwnd) && win.getPidTid(w.hwnd).pid === w.pid && (!w.codex || verifiedPopout(w.hwnd, w.pid));
  }

  // 等跨屏校正结束再收侧栏。只通知真正落位、仍可见且身份未变的独立窗口，不耽搁 Claude 的 onArranged。
  function reportCodexPositions(plan, manual = false) {
    if (dryRun) return;
    const windows = [];
    for (const { win: w, rect } of plan) {
      if (!w.codex || !placed.has(w.hwnd) || !stillTarget(w)) continue;
      if (paused && !manual) {
        pausedCodex.set(w.hwnd, w);
        continue;
      }
      if (!win.isWindowVisible(w.hwnd) || win.isCloaked(w.hwnd) || win.isIconic(w.hwnd) ||
          win.isZoomed(w.hwnd) || offBy(w.hwnd, rect)) continue;
      pausedCodex.delete(w.hwnd); // 暂停时已经手动排好，恢复时不用再排
      if (opts.onCodexArranged) windows.push({ hwnd: w.hwnd, pid: w.pid });
    }
    if (windows.length) notifyCodex('onCodexArranged', windows);
  }

  /** 把窗口可见部分放到 target，补偿透明边框 */
  function place({ hwnd, codex }, target) {
    const wr = win.windowRect(hwnd);
    const fr = win.frameRect(hwnd);
    const ml = fr[0] - wr[0];
    const mt = fr[1] - wr[1];
    const mr = wr[2] - fr[2];
    const mb = wr[3] - fr[3];
    const [L0, T0, R0, B0] = target;
    // 高缩放下 Codex 会在 WM_WINDOWPOSCHANGING 里把列宽撑回 480 个逻辑像素。
    // 只对已核验的独立窗口跳过这一步，仍按正常的尺寸变更通知让内容重新布局。
    const flags = C.SWP_NOZORDER | C.SWP_NOACTIVATE | C.SWP_NOOWNERZORDER;
    act.setWindowPos(
      hwnd,
      0,
      L0 - ml,
      T0 - mt,
      R0 - L0 + ml + mr,
      B0 - T0 + mt + mb,
      codex ? flags | C.SWP_NOSENDCHANGING : flags
    );
  }

  async function applyPlan(plan, canPlace = stillTarget) {
    let todo = [];
    for (const { win: w, rect } of plan) {
      if (!canPlace(w)) continue;
      if (win.isZoomed(w.hwnd)) {
        // 最大化的窗口先还原（不抢焦点），再按格子摆
        if (dryRun) L.info(`${tag}会先还原最大化的窗口「${shortTitle(w.title)}」`);
        else {
          act.showWindow(w.hwnd, C.SW_SHOWNOACTIVATE);
          await sleep(50);
        }
      }
      if (offBy(w.hwnd, rect, 1)) todo.push([w, rect]);
    }
    if (dryRun) {
      for (const [w, rect] of todo) {
        L.info(`${tag}会把「${shortTitle(w.title)}」从 ${formatRect(win.frameRect(w.hwnd))} 挪到 ${formatRect(rect)}`);
      }
      return;
    }
    // 跨不同缩放的屏移动时，Claude 会按新 DPI 自己改一次尺寸，所以多校正两轮
    for (let round = 0; round < 3 && todo.length; round++) {
      for (const [w, rect] of todo) if (canPlace(w)) place(w, rect);
      await sleep(120);
      todo = todo.filter(([w, rect]) => canPlace(w) && offBy(w.hwnd, rect, 1));
    }
    for (const [w, rect] of todo) {
      L.warn(
        `窗口「${shortTitle(w.title)}」没能精确放到目标位置：目标 ${formatRect(rect)} 实际 ${formatRect(win.frameRect(w.hwnd))}（可能是窗口最小宽度限制）`
      );
    }
  }

  /**
   * 把会话窗口提到最前面（不含主窗口），不抢焦点、不改位置。
   * 当前在前台的如果是会话窗口，它保持在最上面，其余的紧跟在它后面；
   * raise_restores_minimized=true 时，最小化的会话窗口也还原出来。返回处理的窗口数。
   */
  function raiseAllWindows(c) {
    const windows = collectWindows(c);
    const mains = tracker.mains();
    const ok = new Set([null, '最大化', '太小']);
    if (c.raise_restores_minimized) ok.add('最小化');
    const targets = windows.filter((w) => ok.has(w.skip) && (w.codex || !mains.has(w.hwnd)) && stillTarget(w)).map((w) => w.hwnd);
    if (dryRun) return targets.length;
    for (const h of targets) {
      if (win.isIconic(h)) act.showWindowAsync(h, C.SW_SHOWNOACTIVATE); // 异步：对方卡住也不会把这里拖住
    }
    const flags = C.SWP_NOMOVE | C.SWP_NOSIZE | C.SWP_NOACTIVATE | C.SWP_NOOWNERZORDER | C.SWP_ASYNCWINDOWPOS;
    const fg = win.foregroundWindow();
    if (targets.includes(fg)) {
      let after = fg;
      for (const h of targets) {
        if (h === fg) continue;
        act.setWindowPos(h, after, 0, 0, 0, 0, flags);
        after = h;
      }
    } else {
      for (const h of [...targets].reverse()) act.setWindowPos(h, C.HWND_TOP, 0, 0, 0, 0, flags);
    }
    return targets.length;
  }

  /** 鼠标键正按在这个窗口上——说明是直接点窗口切过来的，不是从任务栏 / Alt+Tab */
  function mouseDownInside(hwnd) {
    if (!win.anyMouseButtonDown()) return false;
    const pt = win.cursorPos();
    if (!pt) return false;
    const [L0, T0, R0, B0] = win.windowRect(hwnd);
    return L0 <= pt[0] && pt[0] < R0 && T0 <= pt[1] && pt[1] < B0;
  }

  // ---- 配置 / 暂停 ----

  function reloadConfig(force = false) {
    const oldAuto = cfg.data.auto_arrange;
    const oldHotkey = cfg.data.hotkey;
    const oldOrder = JSON.stringify(cfg.data.monitor_order);
    const oldHideMain = cfg.data.hide_main_window;
    if (!cfg.reload(force)) return;
    L.info('配置已重新读取');
    if (cfg.data.auto_arrange !== oldAuto) setPaused(!cfg.data.auto_arrange);
    if (cfg.data.hotkey !== oldHotkey) emit({ what: 'hotkey', hotkey: getHotkey(), paused });
    if (JSON.stringify(cfg.data.monitor_order) !== oldOrder) emit({ what: 'order', hotkey: getHotkey(), paused });
    if (cfg.data.hide_main_window !== oldHideMain) emit({ what: 'hide-main', hotkey: getHotkey(), paused });
  }

  /**
   * 改屏幕顺序（先往哪个屏放）：写进配置文件的 monitor_order，然后马上按新顺序重排一次（暂停了自动平铺也排，
   * 和手动“立即重排”一样）。order 是 MONITOR_ORDERS 里的一种写法，或者 [2, 3, 1] 这样的屏幕序号数组。
   * 返回是否改成了；配置文件里有写错的地方、或者写不进去时返回 false 并记日志，配置文件保持原样。
   */
  function setMonitorOrder(order) {
    const wanted = checkMonitorOrder(order);
    if (wanted == null) return false;
    const key = JSON.stringify(wanted);
    reloadConfig();
    if (JSON.stringify(cfg.data.monitor_order) === key) {
      // 重接显示器后，用户可能点回原来的顺序，要求按当前桌面再摆一次。
      schedule('重新应用屏幕顺序', 50);
      return true;
    }
    try {
      writeConfigValue(cfg.path, 'monitor_order', Array.isArray(wanted) ? `[${wanted.join(', ')}]` : key);
    } catch (err) {
      L.error(`屏幕顺序没改成，配置文件改不了：${err.message}`);
      return false;
    }
    reloadConfig(true);
    if (JSON.stringify(cfg.data.monitor_order) !== key) return false; // 写进去了却没读回来（配置里别的地方数值不对），日志里已有原因
    L.info(`屏幕顺序改成：${monitorOrderText(wanted)}`);
    schedule('改了屏幕顺序', 50);
    return true;
  }

  /**
   * 开关“自动隐藏主窗口”（被控端窗口里那一栏）：写进配置文件的 hide_main_window，下次排新窗口时生效，不动现在的窗口。
   * 返回是否改成了；配置文件里有写错的地方、或者写不进去时返回 false 并记日志，配置文件保持原样。
   */
  function setHideMainWindow(on) {
    const wanted = !!on;
    reloadConfig();
    if (cfg.data.hide_main_window === wanted) return true;
    try {
      writeConfigValue(cfg.path, 'hide_main_window', String(wanted));
    } catch (err) {
      L.error(`自动隐藏主窗口没改成，配置文件改不了：${err.message}`);
      return false;
    }
    reloadConfig(true);
    if (cfg.data.hide_main_window !== wanted) return false; // 写进去了却没读回来（配置里别的地方数值不对），日志里已有原因
    L.info(wanted ? '自动隐藏主窗口：已打开，新开会话窗口后把 Claude 主窗口收到托盘' : '自动隐藏主窗口：已关闭');
    return true;
  }

  /** 托盘菜单“屏幕顺序”要列的选项和现在选中的那一项（见 layout.js 的 monitorOrderChoices），按现在接着的屏算 */
  function orderChoices() {
    return monitorOrderChoices(cfg.data.monitor_order, win.enumMonitors());
  }

  // 插拔一块显示器有时会连报几次尺寸、缩放和编号变化。等桌面稳定后再刷新菜单和布局。
  function displaysChanged() {
    if (!hooks.length) return;
    clearTimer('verify');
    verifyTargets.clear();
    clearTimer('displays');
    timers.displays = setTimeout(() => {
      timers.displays = null;
      reloadConfig();
      emit({ what: 'displays' });
      if (!paused && lastPlan.length && !timers.arrange && !waiters.length) schedule('显示器变化', 0);
    }, 800);
  }

  function setPaused(value) {
    const p = !!value;
    const changed = p !== paused;
    paused = p;
    if (p) {
      for (const w of newWindows.values()) if (w.codex) pausedCodex.set(w.hwnd, w);
      // 首轮跨屏校正仍未落位，暂停会取消即将进行的延迟复查。
      for (const { win: w, rect } of verifyTargets.values()) {
        if (w.codex && placed.has(w.hwnd) && stillTarget(w) && offBy(w.hwnd, rect)) pausedCodex.set(w.hwnd, w);
      }
      newWindows.clear();
      clearTimer('raise');
      if (restoring && !restoring.manualRaise) restoring.raise = false;
      clearTimer('verify');
      verifyTargets.clear();
      // 还有 arrange() 在等结果时不取消（手动重排暂停时照样能用）
      if (!waiters.length) {
        if (restoring) restoring.arrange = false;
        rerun = false;
        clearTimer('arrange');
        if (manualRaisePending) doRaise(true);
      }
    } else if (changed && pausedCodex.size) {
      // 只为仍有效的 Codex 窗口补排。已经到过格子的窗口保留原有顺序。
      const pending = [...pausedCodex.values()].filter((w) => stillTarget(w) &&
        win.isWindowVisible(w.hwnd) && !win.isCloaked(w.hwnd) && !win.isIconic(w.hwnd) &&
        !(cfg.data.skip_maximized && win.isZoomed(w.hwnd)));
      pausedCodex.clear();
      for (const w of pending) if (!placed.has(w.hwnd)) newWindows.set(w.hwnd, w);
      if (pending.length && !waiters.length) schedule('恢复自动平铺', cfg.data.delay_ms);
    }
    L.info(`自动平铺${p ? '已暂停' : '已恢复'}`);
    if (changed) emit({ what: 'paused', paused, hotkey: getHotkey() });
  }

  function getHotkey() {
    const raw = cfg.data.hotkey;
    if (raw !== hk.raw) {
      hk.raw = raw;
      try {
        hk.acc = hotkeyToAccelerator(raw);
      } catch (err) {
        hk.acc = '';
        L.error(`快捷键配置有误：${err.message}`);
      }
    }
    return hk.acc;
  }

  // ---- 计时器 ----

  function clearTimer(name) {
    if (timers[name]) clearTimeout(timers[name]);
    timers[name] = null;
  }

  function armArrange(ms, restored = false) {
    clearTimer('arrange');
    timers.arrange = setTimeout(() => {
      timers.arrange = null;
      doArrange(restored).catch((err) => L.error('重排出错', err));
    }, ms);
  }

  /** 过 delay 毫秒重排；期间又有事件就重新计时（防抖） */
  function schedule(reason, delay) {
    pendingReason = reason;
    retryCount = 0;
    armArrange(Math.max(0, Number(delay) || 0));
  }

  function scheduleRaise(reason, delay) {
    raiseReason = reason;
    clearTimer('raise');
    timers.raise = setTimeout(() => {
      timers.raise = null;
      try {
        reloadConfig();
        doRaise();
      } catch (err) {
        L.error('提到最前出错', err);
      }
    }, delay);
  }

  function finishBusy() {
    busy = false;
    if (rerun) {
      rerun = false;
      armArrange(50);
    }
    armVerify();
  }

  function armVerify() {
    clearTimer('verify');
    if (!verifyTargets.size || paused || dryRun) return;
    const due = Math.min(...Array.from(verifyTargets.values(), (target) => target.due));
    timers.verify = setTimeout(() => {
      timers.verify = null;
      doVerify().catch((err) => L.error('复查出错', err));
    }, Math.max(0, due - Date.now()));
  }

  // ---- 重排 / 提到最前 / 复查 ----

  // 已有窗口可能就停在第一格。先等启动核验，再枚举一次，避免新窗口先覆盖旧窗。
  function waitForRestore(op, manual = false) {
    if (dryRun || !opts.pendingCodexRestore) return false;
    if (!restoring) {
      let pending;
      try {
        pending = opts.pendingCodexRestore();
        if (!pending || pending === lastRestore || typeof pending.then !== 'function') return false;
      } catch (err) {
        L.error('查询 Codex 窗口恢复状态出错', err);
        return false;
      }
      const job = restoring = { arrange: false, raise: false, manualRaise: false };
      const resume = () => {
        if (restoring !== job) return; // 停机或重启
        restoring = null;
        lastRestore = pending; // 关闭再打开 Codex 时同一引擎还可能等另一轮核验
        // 同一批请求只等待一次，避免失败的查询返回新的已拒绝 Promise 时不断重试。
        if (job.arrange && !timers.arrange) armArrange(0, true);
        if (job.arrange && job.manualRaise) manualRaisePending = true;
        if (job.raise && !job.arrange) {
          try {
            raiseNow();
          } catch (err) {
            L.error('提到最前出错', err);
          }
        }
      };
      Promise.resolve(pending).then(resume, (err) => {
        if (restoring === job) L.error('恢复 Codex 窗口出错', err);
        resume();
      });
    }
    restoring[op] = true;
    if (manual) restoring.manualRaise = true;
    return true;
  }

  async function doArrange(restored = false) {
    if (busy) {
      rerun = true;
      return;
    }
    if (!restored && waitForRestore('arrange')) return;
    reloadConfig();
    const c = cfg.data;
    const monitors = getMonitors(c.monitor_order);
    const stationary = [];
    const windows = collectWindows(c, stationary);
    const elig = windows.filter((w) => w.skip == null);
    // 用户正在拖某个会话窗口时先别动，等松手
    if (retryCount < 40 && [...new Set(elig.map((w) => w.tid))].some((t) => win.inMoveSize(t))) {
      retryCount += 1;
      armArrange(300);
      return;
    }
    busy = true;
    const done = waiters.splice(0);
    const reason = pendingReason;
    const myEpoch = epoch;
    let summary = null;
    try {
      const newOrder = [...newWindows.keys()];
      newWindows.clear();
      const plan = planLayout(c, monitors, windows, newOrder, monitorOf, stationary);
      lastPlan = plan;
      placed = new Set(plan.map((p) => p.win.hwnd));
      await applyPlan(plan);
      stats.arranges += 1;
      summary = describePlan(plan, monitors);
      L.info(`${tag}重排（${reason}）：${summary}`);
      if (myEpoch !== epoch) return; // 摆的过程中被 stop() 了
      reportCodexPositions(plan, done.length > 0);
      for (const cb of arrangedListeners) {
        try {
          cb({ reason });
        } catch (err) {
          L.error('onArranged 回调出错', err);
        }
      }
      // 连续弹窗时，前一扇 Codex 可能仍在加载。按最新布局纠偏，但不能每次都推迟它的复查时间。
      const newSet = new Set(newOrder);
      const prior = verifyTargets;
      verifyTargets = new Map();
      if (!dryRun && !paused) {
        const due = Date.now() + 1200;
        for (const { win: w, rect } of plan) {
          if (!placed.has(w.hwnd)) continue;
          const old = prior.get(w.hwnd);
          const continuing = w.codex && old?.win.codex && old.win.pid === w.pid;
          if (continuing || newSet.has(w.hwnd)) {
            verifyTargets.set(w.hwnd, { win: w, rect, due: continuing ? old.due : due });
          }
        }
      }
      if (c.raise_all || manualRaisePending) {
        raiseReason = manualRaisePending ? '手动' : reason;
        raiseNow();
      }
      if (c.hide_main_window && newOrder.length) hideMainWindows(windows, newOrder);
    } finally {
      for (const resolve of done) resolve(summary);
      finishBusy();
    }
  }

  function doRaise(manual = false) {
    if (waitForRestore('raise', manual || manualRaisePending)) return 0;
    return raiseNow();
  }

  function raiseNow() {
    manualRaisePending = false;
    const n = raiseAllWindows(cfg.data);
    stats.raises += 1;
    L.info(`${tag}把 ${n} 个会话窗口提到最前（${raiseReason}）`);
    return n;
  }

  /** 新会话窗口出来后，把 Claude 主窗口收到托盘（和点主窗口右上角的关闭一样） */
  function hideMainWindows(windows, newOrder) {
    const newSet = new Set(newOrder);
    const pids = new Set(windows.filter((w) => !w.codex && newSet.has(w.hwnd) && w.skip == null).map((w) => w.pid));
    for (const pid of pids) {
      const main = tracker.mainByPid.get(pid);
      if (!main || newSet.has(main) || !win.isWindow(main) || !win.isWindowVisible(main) || win.getPidTid(main).pid !== pid) continue;
      if (!hasTrayHost(pid)) {
        L.warn('没找到 Claude 的托盘图标，关闭主窗口可能会让 Claude 退出，这次不收起主窗口');
        continue;
      }
      if (claudeTrayDisabled(claudeDataDirs())) {
        L.warn('Claude 设置里关掉了托盘图标，关闭主窗口会让 Claude 整个退出，所以不收起主窗口');
        continue;
      }
      act.postMessage(main, C.WM_CLOSE, 0, 0);
      L.info(dryRun ? `${tag}会把 Claude 主窗口收到托盘` : '已把 Claude 主窗口收到托盘');
    }
  }

  async function doVerify() {
    if (busy) return; // 重排或跨屏校正结束时由 finishBusy 继续计时
    const myEpoch = epoch;
    const canPlace = (w) => myEpoch === epoch && !paused && placed.has(w.hwnd) && stillTarget(w) &&
      win.isWindowVisible(w.hwnd) && !win.isIconic(w.hwnd) && !win.isZoomed(w.hwnd) && !win.inMoveSize(w.tid);
    const now = Date.now();
    const plan = [];
    busy = true;
    try {
      for (const [hwnd, { win: w, rect, due }] of verifyTargets) {
        if (due > now) continue;
        verifyTargets.delete(hwnd);
        if (canPlace(w) && offBy(hwnd, rect)) plan.push({ win: w, rect });
      }
      if (!plan.length) return;
      L.info(`复查：${plan.length} 个新窗口被挪动过，重新放回`);
      await applyPlan(plan, canPlace);
      if (myEpoch === epoch) reportCodexPositions(plan);
    } finally {
      finishBusy();
    }
  }

  // ---- 窗口事件 ----

  // SHOW 早于页面就绪。只在 WinEvent 里记下身份，离开钩子再让被控端核验。
  // 暂停自动平铺时也可以核验，方便之后手动重排；核验本身不能触发平铺。
  function inspectCodexLater(hwnd, pid) {
    if (dryRun || !opts.onCodexShown || codexShows.get(hwnd)?.pid === pid) return;
    const show = { pid };
    codexShows.set(hwnd, show);
    setTimeout(() => {
      if (codexShows.get(hwnd) !== show) return; // 已隐藏、销毁、复用或停机
      try {
        if (!win.isWindow(hwnd) || win.getPidTid(hwnd).pid !== pid || win.getRoot(hwnd) !== hwnd ||
            !win.isWindowVisible(hwnd) || win.getOwner(hwnd) || (win.getExStyle(hwnd) & (C.WS_EX_TOOLWINDOW | C.WS_EX_NOACTIVATE)) ||
            verifiedPopout(hwnd, pid)) {
          codexShows.delete(hwnd);
          return;
        }
        notifyCodex('onCodexShown', hwnd, pid);
      } catch (err) {
        L.error('检查新显示的 Codex 窗口出错', err);
      }
    }, 0);
  }

  function noteOpened(w) {
    const { hwnd, pid, codex } = w;
    // 同一次显示可能同时收到 SHOW 和核验通过通知。已排队或已在格子里的窗口无需再次重排。
    if (codex) {
      if (newWindows.has(hwnd)) return;
      const target = placed.has(hwnd) && lastPlan.find((p) => p.win.hwnd === hwnd && p.win.pid === pid);
      if (target && !offBy(hwnd, target.rect)) return;
      if (paused) {
        pausedCodex.set(hwnd, w);
        return;
      }
    }
    newWindows.set(hwnd, w);
    L.info(`发现新窗口：${hwnd}「${win.getTitle(hwnd)}」`);
    schedule('新窗口', cfg.data.delay_ms);
  }

  // Windows 的 SHOW 通常早于 Codex 会话身份核验，等被控端确认新独立窗口后补一次。
  function codexOpened(hwnd) {
    if (!hooks.length || !Number.isSafeInteger(hwnd) || hwnd <= 0) return;
    reloadConfig();
    if (!win.isWindow(hwnd) || win.getRoot(hwnd) !== hwnd || !win.isWindowVisible(hwnd)) return;
    const w = candidate(cfg.data, hwnd, { refreshed: new Set() });
    if (w?.codex) noteOpened(w);
  }

  function onWinEvent(hook, event, hwndRaw, idObject, idChild) {
    if (!hooks.length || idObject !== 0 || idChild !== 0 || !hwndRaw) return;
    const hwnd = win.num(hwndRaw);
    stats.events += 1;
    try {
      if (event === C.EVENT_OBJECT_DESTROY || event === C.EVENT_OBJECT_HIDE) {
        codexShows.delete(hwnd);
        pausedCodex.delete(hwnd);
        verifyTargets.delete(hwnd);
        const wasNew = newWindows.delete(hwnd);
        if (event === C.EVENT_OBJECT_DESTROY) {
          tracker.forget(hwnd);
          if (opts.onCodexDestroyed && !dryRun) notifyCodex('onCodexDestroyed', hwnd);
        }
        if (placed.delete(hwnd) && !wasNew) {
          stats.claudeEvents += 1;
          if (!paused) {
            if (cfg.data.rearrange_on_close) {
              // 重排完会顺带把所有窗口提到最前
              L.info(`窗口关闭/隐藏：${hwnd}`);
              schedule('窗口关闭', cfg.data.delay_ms);
            } else if (cfg.data.raise_all) {
              scheduleRaise('窗口关闭', 150);
            }
          }
        }
        return;
      }
      if (win.getRoot(hwnd) !== hwnd) return;
      const w = candidate(cfg.data, hwnd, event === C.EVENT_OBJECT_SHOW
        ? { refreshed: new Set(), onUnverified: inspectCodexLater } : undefined);
      if (!w) return;
      const { pid, codex } = w;
      stats.claudeEvents += 1;
      if (event === C.EVENT_OBJECT_CREATE) {
        if (!codex) tracker.noteCreated(hwnd);
        return;
      }
      if (event === C.EVENT_SYSTEM_FOREGROUND) {
        reloadConfig();
        if (paused || !cfg.data.raise_all) return;
        if (Date.now() < ignoreUntil) return; // 被控端自己为远程输入切的前台，不算用户切换
        if (!codex && hwnd === tracker.mainOf(pid, candidatesOf(cfg.data, pid))) return; // 主窗口不算
        if (mouseDownInside(hwnd)) return; // 直接点窗口切过来的，不动别的窗口
        scheduleRaise('切换到会话窗口', 60);
        return;
      }
      if (event === C.EVENT_SYSTEM_MINIMIZESTART || event === C.EVENT_SYSTEM_MINIMIZEEND) {
        reloadConfig();
        if (paused) return;
        if (Date.now() < holdUntil) return; // 被控端"显示桌面"再原样还原，窗口都回原位，不用重排
        if (!codex && hwnd === tracker.mainOf(pid, candidatesOf(cfg.data, pid)) && !cfg.data.include_main_window) return;
        // 最小化时不动别的窗口；还原时重排一次，按它原来的位置插回去
        if (event === C.EVENT_SYSTEM_MINIMIZEEND) {
          L.info(`窗口还原：${hwnd}「${win.getTitle(hwnd)}」`);
          schedule('窗口还原', cfg.data.delay_ms);
        }
        return;
      }
      if (event !== C.EVENT_OBJECT_SHOW) return;
      // 显示：Claude 会复用隐藏的旧窗口来开新会话，所以以“显示”为准，不只看“创建”
      reloadConfig();
      if (paused && !codex) return;
      if (!codex && hwnd === tracker.mainOf(pid, candidatesOf(cfg.data, pid)) && !cfg.data.include_main_window) return;
      noteOpened(w);
    } catch (err) {
      L.error('处理窗口事件出错', err);
    }
  }

  // ---- 对外接口 ----

  function start() {
    if (hooks.length) return true;
    reloadConfig();
    if (unregisterTimer) {
      clearTimeout(unregisterTimer);
      unregisterTimer = null;
    }
    if (!winEventCb) winEventCb = win.registerWinEventProc(onWinEvent);
    const flags = C.WINEVENT_OUTOFCONTEXT | C.WINEVENT_SKIPOWNPROCESS;
    function install(min, max, name) {
      try {
        const h = win.setWinEventHook(min, max, winEventCb, flags);
        if (!h) throw new Error('SetWinEventHook 未返回句柄');
        hooks.push(h);
        return true;
      } catch (err) {
        L.error(`安装窗口事件钩子失败（${name}）`, err);
        return false;
      }
    }
    // 无法收到 SHOW / DESTROY 时不能发现新窗、也不能安全清理旧句柄。交给主进程重试。
    if (!install(C.EVENT_OBJECT_CREATE, C.EVENT_OBJECT_HIDE, '窗口创建/销毁/显示/隐藏')) {
      stop();
      return false;
    }
    // 还原时重排和切换时提到前台是附加功能，单独失败仍可自动平铺。
    install(C.EVENT_SYSTEM_MINIMIZESTART, C.EVENT_SYSTEM_MINIMIZEEND, '最小化/还原');
    install(C.EVENT_SYSTEM_FOREGROUND, C.EVENT_SYSTEM_FOREGROUND, '前台切换');
    stats.startedAt = Date.now();
    L.info(
      `平铺已启动（配置 ${cfg.path}，自动平铺${paused ? '已暂停' : '开启'}${dryRun ? '，演练模式：只算不动窗口' : ''}）`
    );
    if (cfg.data.arrange_on_start && !paused) schedule('启动', cfg.data.delay_ms);
    return true;
  }

  function stop() {
    const wasRunning = hooks.length > 0;
    for (const h of hooks) win.unhookWinEvent(h);
    hooks = [];
    for (const name of Object.keys(timers)) clearTimer(name);
    epoch += 1;
    rerun = false;
    restoring = null;
    lastRestore = null;
    manualRaisePending = false;
    codexShows.clear();
    pausedCodex.clear();
    placed.clear();
    newWindows.clear();
    verifyTargets.clear();
    for (const resolve of waiters.splice(0)) resolve(null);
    // 取消钩子之后，系统队列里可能还有已经发出的事件，回调过一会儿再注销
    if (winEventCb && !unregisterTimer) {
      unregisterTimer = setTimeout(() => {
        unregisterTimer = null;
        if (!hooks.length && winEventCb) {
          win.unregisterCallback(winEventCb);
          winEventCb = null;
        }
      }, 2000);
    }
    if (wasRunning) L.info('平铺已停止');
  }

  /** 马上重排一次（和 Python 版 /tile 一样过 50 毫秒执行）。返回的 Promise 在排完后给出排列结果的描述，被取消时给 null */
  function arrange(reason = '手动') {
    return new Promise((resolve) => {
      waiters.push(resolve);
      schedule(reason, 50);
    });
  }

  /** 把所有会话窗口提到最前，返回处理的窗口数 */
  function raiseAll(reason = '手动') {
    reloadConfig();
    raiseReason = reason;
    return doRaise(true);
  }

  /** 识别结果和排列计划（和 Python 版 --list 的输出一样），不移动任何窗口 */
  function status() {
    reloadConfig();
    const c = cfg.data;
    const lines = ['显示器（按排列顺序）：'];
    const monitors = getMonitors(c.monitor_order);
    monitors.forEach((m, i) => {
      const [L0, T0, R0, B0] = m.work;
      lines.push(
        `  第${i + 1}个排：屏幕序号 ${m.number}${m.primary ? '（主屏）' : ''}，从左数第${m.ltrIndex}个  ` +
          `工作区 ${R0 - L0}x${B0 - T0} @ (${L0},${T0})  缩放 ${Math.round((m.dpi * 100) / 96)}%`
      );
    });
    const stationary = [];
    const windows = collectWindows(c, stationary);
    lines.push('', '会话窗口：');
    if (!windows.length) lines.push('  （没找到）');
    for (const w of windows) {
      lines.push(`  ${String(w.hwnd).padEnd(10)} ${(w.skip || '参与平铺').padEnd(8)} ${w.title || '(无标题)'}`);
    }
    const plan = planLayout(c, monitors, windows, [], monitorOf, stationary);
    lines.push('', '排列计划（只是预览，不会移动窗口）：');
    for (const p of plan) lines.push(`  ${monitorLabel(p.monitor)}  ${shortTitle(p.win.title)}  -> ${formatRect(p.rect)}`);
    return lines.join('\n');
  }

  return {
    start,
    stop,
    displaysChanged,
    codexOpened,
    scheduleCodexResume() {
      if (hooks.length && !paused) schedule('解锁后核对 Codex 窗口', cfg.data.delay_ms);
    },
    arrange,
    raiseAll,
    status,
    setPaused,
    setMonitorOrder,
    setHideMainWindow,
    monitorOrderChoices: orderChoices,
    get paused() {
      return paused;
    },
    /** 配置里现在的屏幕顺序（monitor_order）："left-to-right" 这样的写法，或者 [2, 1, 3] 这样自己指定的数组 */
    get monitorOrder() {
      const order = cfg.data.monitor_order;
      return Array.isArray(order) ? [...order] : order;
    },
    /** 新开会话窗口、排好以后，是不是把 Claude 主窗口收到托盘（配置的 hide_main_window） */
    get hideMainWindow() {
      return cfg.data.hide_main_window;
    },
    /** 配置的快捷键换成 Electron 加速键写法，如 "Control+Alt+Shift+T"；没有或写错了是 '' */
    get hotkey() {
      return getHotkey();
    },
    /** 被控端为远程输入把会话窗口切到前台之前调用：这段时间里的前台切换不触发“全部提到最前” */
    ignoreActivation(ms = 1500) {
      ignoreUntil = Math.max(ignoreUntil, Date.now() + Math.max(0, Number(ms) || 0));
    },
    /**
     * 被控端要让资源管理器"显示桌面"、再把窗口原样还原（挪开前台的管理员窗口，../elevated.js）之前调用：
     * 这段时间里的前台切换、最小化、还原都不理。不然 Windows 在中途把前台交给某个会话窗口时，平铺会把
     * 最小化的会话窗口都还原出来，还原时又按新的先后重排一次
     */
    hold(ms) {
      const until = Date.now() + Math.max(0, Number(ms) || 0);
      ignoreUntil = Math.max(ignoreUntil, until);
      holdUntil = Math.max(holdUntil, until);
    },
    /** 订阅状态变化：cb({ what: 'paused' | 'hotkey' | 'order' | 'hide-main', paused, hotkey })。返回取消订阅的函数 */
    onChange(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    /**
     * 每次重排摆完窗口以后调 cb({ reason })（演练模式只算不摆，也照样调）。被控端用它在窗口被挪到宽的位置以后
     * 收手机新建的会话窗口的侧边栏（sessions 的 afterArrange，docs/07）。回调要自己很快返回，费时的事放到后面做。返回取消订阅的函数
     */
    onArranged(cb) {
      arrangedListeners.add(cb);
      return () => arrangedListeners.delete(cb);
    },
    get configPath() {
      return cfg.path;
    },
    get logPath() {
      return logPath;
    },
    get running() {
      return hooks.length > 0;
    },
    get dryRun() {
      return dryRun;
    },
    /** 调试用的计数：收到的事件数、其中受管理窗口的事件数、重排次数、提到最前次数 */
    get stats() {
      return { ...stats, lastPlanSize: lastPlan.length };
    },
  };
}

// ---------------------------------------------------------------- 显示器顺序

let orderCfg = null;

/**
 * 按平铺配置的 monitor_order 排好的显示器，和平铺往屏上放窗口的先后一致。
 * 被控端给控制端的窗口列表排先后用（../winorder.js）。不依赖平铺引擎在不在跑：
 * 暂停了、被旧的 Python 版顶掉了、开发时设了 RC_HOST_NO_TILER，列表照样按同一份配置的屏幕顺序排。
 * 配置文件改过会重新读（只比较修改时间）；读失败沿用上一次的。
 */
function orderedMonitors(configPath = defaultConfigPath()) {
  if (!orderCfg || orderCfg.path !== configPath) orderCfg = new Config(configPath);
  else orderCfg.reload();
  win.ensureDpiAware();
  return orderMonitors(win.enumMonitors(), orderCfg.data.monitor_order);
}

/** 电脑上所有显示器（物理像素，不排序）：看整个桌面时用（协议文档 2.11） */
function allMonitors() {
  win.ensureDpiAware();
  return win.enumMonitors();
}

module.exports = { createTiler, orderedMonitors, allMonitors };
