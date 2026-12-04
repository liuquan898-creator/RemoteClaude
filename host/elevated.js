'use strict';

/**
 * 以管理员身份运行的窗口挡住远程输入（被控端 0.9.38 起，docs/02 坑 13、docs/05 2.50）。
 *
 * 被控端是普通权限（中完整性级别）。Windows 的 UIPI 不让它往权限更高的窗口注入键鼠，而且只要**前台**是这种窗口
 * （任务管理器默认就以管理员身份运行），SendInput 注入的所有键鼠都被系统丢掉，点别的窗口也一样；SendInput 照样
 * 报成功，看不出来。看整个桌面时被控端靠注入的点击本身切换前台，所以任务管理器一到前台就再也切不走。
 * 被控端自己也挪不开它：SetForegroundWindow、AttachThreadInput、ShowWindow、SetWindowPos 对它都不管用。
 * 资源管理器的"显示桌面"能把它最小化，前台回到桌面以后注入就恢复正常。
 *
 * 这里的做法：
 * - 点、滚的位置是普通窗口，前台却是管理员窗口：让资源管理器"显示桌面"，再把跟着被最小化的普通窗口还原
 *   （不激活，从后往前，保持原来的前后顺序），管理员窗口留在最小化，然后照常注入。效果和电脑前的人点一下
 *   别的窗口差不多，只是管理员窗口被最小化了，不是退到后面。
 * - 点、滚的位置本身是管理员窗口，或者前台是管理员窗口时按键、打字、粘贴（只能交给前台窗口）：不注入，
 *   回 'elevated'，手机上提示（点一下别的窗口会把它最小化）。
 * - 挪不开（找不到任务栏、等了 1.5 秒前台还是它）：回 'elevated'；同一个窗口半分钟内不再试，免得每点一下
 *   所有窗口都闪一次。
 * 判断、挪窗口都在被控端主进程里，不放宽任何校验：被控端还是普通权限，管理员窗口本身照样操作不了。
 */

const ESCAPE_TIMEOUT_MS = 1500;
const POLL_MS = 30;
const SETTLE_POLLS = 3;
const RETRY_AFTER_MS = 30000;
const LOG_EVERY_MS = 60000;

/**
 * @param {object} deps
 * @param {object} deps.win 窗口操作：foreground()、isAbove(hwnd)、rootAt(pt)、shownWindows()、isIconic(hwnd)、
 *   restore(hwnd)、showDesktop()、title(hwnd)、exeName(hwnd)
 * @param {(ms: number) => Promise<void>} deps.sleep
 * @param {(ms: number) => void} [deps.hold] 挪窗口期间叫平铺别管窗口的最小化、还原、前台切换
 * @param {(msg: string) => void} [deps.log]
 * @param {() => number} [deps.now]
 */
function createElevatedFront({ win, sleep, hold = () => {}, log = () => {}, now = Date.now }) {
  const failedAt = new Map(); // 挪不开的管理员窗口 -> 什么时候试的
  const loggedAt = new Map();

  function note(key, msg) {
    const t = now();
    const last = loggedAt.get(key);
    if (last != null && t - last < LOG_EVERY_MS) return;
    if (loggedAt.size > 64) loggedAt.clear();
    loggedAt.set(key, t);
    log(msg);
  }

  function describe(hwnd) {
    return `「${win.title(hwnd) || '无标题'}」（${win.exeName(hwnd) || '读不到进程'}）`;
  }

  /** 前台是权限比被控端高的窗口时返回它（这时注入的键鼠全被系统丢掉），否则 0 */
  function front() {
    const fg = win.foreground();
    return fg && win.isAbove(fg) ? fg : 0;
  }

  async function waitUntil(cond, deadline) {
    while (!cond()) {
      if (now() >= deadline) return false;
      await sleep(POLL_MS);
    }
    return true;
  }

  /**
   * 把前台的管理员窗口挪开（见文件头）。why 写进日志。
   * 返回 true 表示前台已经不是管理员窗口了（本来就不是也算）
   */
  async function clear(why) {
    const fg = front();
    if (!fg) return true;
    const failed = failedAt.get(fg);
    if (failed != null && now() - failed < RETRY_AFTER_MS) return false;
    const shown = win.shownWindows();
    hold(ESCAPE_TIMEOUT_MS + 1000);
    if (!win.showDesktop()) {
      failedAt.set(fg, now());
      log(`前台是管理员权限的窗口${describe(fg)}，${why}；没找到任务栏，没法让资源管理器把它挪开`);
      return false;
    }
    const deadline = now() + ESCAPE_TIMEOUT_MS;
    const moved = await waitUntil(() => !front(), deadline);
    // 资源管理器是一个个最小化的：等被最小化的窗口数连着几次不变再还原，不然后面才被最小化的就漏了
    let last = -1;
    let same = 0;
    while (same < SETTLE_POLLS && now() < deadline) {
      await sleep(POLL_MS);
      const n = shown.filter((h) => win.isIconic(h)).length;
      same = n === last ? same + 1 : 0;
      last = n;
    }
    let restored = 0;
    for (let i = shown.length - 1; i >= 0; i--) {
      const h = shown[i];
      if (win.isIconic(h) && !win.isAbove(h)) {
        win.restore(h);
        restored += 1;
      }
    }
    if (moved && !front()) {
      log(`前台是管理员权限的窗口${describe(fg)}，${why}：让资源管理器"显示桌面"把它最小化，还原了 ${restored} 个跟着被最小化的窗口`);
      return true;
    }
    if (failedAt.size > 64) failedAt.clear();
    failedAt.set(fg, now());
    log(`前台是管理员权限的窗口${describe(fg)}，${why}：让资源管理器"显示桌面"以后它还在前台，半分钟内不再试`);
    return false;
  }

  /**
   * 看整个桌面时，在 pt 按下鼠标键、滚滚轮之前调用。返回 null 照常注入，否则是错误码（'elevated'）
   */
  async function beforePointer(pt, why) {
    const target = win.rootAt(pt);
    if (target && win.isAbove(target)) {
      note('target:' + target, `手机点到了管理员权限的窗口${describe(target)}，系统不让被控端操作它`);
      return 'elevated';
    }
    if (!front()) return null;
    if (!(await clear(why))) return 'elevated';
    // 普通窗口都还原了，落点一般还是原来那个窗口；万一换成了管理员窗口，照样不注入
    const after = win.rootAt(pt);
    return after && win.isAbove(after) ? 'elevated' : null;
  }

  /** 按键、打字、粘贴之前调用（它们只能交给前台窗口）。前台是管理员窗口时返回 'elevated'，否则 null */
  function beforeKeys() {
    const fg = front();
    if (!fg) return null;
    note('keys:' + fg, `前台是管理员权限的窗口${describe(fg)}，手机的按键、文字进不去`);
    return 'elevated';
  }

  return { front, clear, beforePointer, beforeKeys };
}

/** 没有这层权限隔离的平台（macOS）用的：什么都不拦，接口和 createElevatedFront 返回的一样 */
const NO_ELEVATED = Object.freeze({
  front: () => 0,
  clear: async () => true,
  beforePointer: async () => null,
  beforeKeys: () => null,
});

module.exports = { createElevatedFront, NO_ELEVATED, ESCAPE_TIMEOUT_MS, RETRY_AFTER_MS };
