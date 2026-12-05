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
 *
 * 被控端 0.9.39 起，管理员在这台电脑上打开了"操作管理员窗口"时（docs/06"替被控端操作管理员窗口"），上面两种情况都
 * 改成经解锁服务（SYSTEM 身份）注入：管理员窗口能直接操作，也不用再把它最小化。deps.service.ready() 说这条通道
 * 能不能用（elevatedinput.js）；不能用（没装服务、没打开开关）就还是上面的做法。真正走哪条路由 main.js 的 inject 按
 * needsService() 决定。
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
 * @param {{ ready: () => Promise<boolean> }} [deps.service] 经解锁服务注入的通道（elevatedinput.js）；不给就是没有
 */
function createElevatedFront({ win, sleep, hold = () => {}, log = () => {}, now = Date.now, service = null }) {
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

  /**
   * 这批输入普通权限注入不进去、得经解锁服务：前台是管理员窗口（注入的全被丢掉），或者鼠标落点是管理员窗口。
   * pt 不给（按键、只松鼠标键）就只看前台。
   * hwnd：打字、粘贴是给哪个窗口的（调用方刚核对过它在前台）。给了就只看它自己是不是管理员窗口：看单个会话窗口时
   * 目标是 Claude 窗口，永远是 false，不会因为前台刚好被管理员窗口抢走，就把给 Claude 的字经服务打进它里面
   */
  function needsService(pt, hwnd) {
    if (hwnd) return win.isAbove(hwnd);
    if (front()) return true;
    if (!pt) return false;
    const target = win.rootAt(pt);
    return !!target && win.isAbove(target);
  }

  /** 解锁服务那条通道能用（管理员打开了开关）：之后的注入经它走，管理员窗口也操作得了 */
  async function viaService(hwnd) {
    if (!service || !(await service.ready())) return false;
    note('service:' + hwnd, `管理员权限的窗口${describe(hwnd)}：手机的键鼠经解锁服务注入`);
    return true;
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
   * 看整个桌面时，在 pt 按下鼠标键、滚滚轮之前调用。返回 null 可以注入（main.js 的 inject 决定经不经解锁服务），
   * 否则是错误码（'elevated'）
   */
  async function beforePointer(pt, why) {
    const target = win.rootAt(pt);
    const targetAbove = !!target && win.isAbove(target);
    const fg = front();
    if (!targetAbove && !fg) return null;
    if (await viaService(targetAbove ? target : fg)) return null;
    if (targetAbove) {
      note('target:' + target, `手机点到了管理员权限的窗口${describe(target)}，系统不让被控端操作它`);
      return 'elevated';
    }
    if (!(await clear(why))) return 'elevated';
    // 普通窗口都还原了，落点一般还是原来那个窗口；万一换成了管理员窗口，照样不注入
    const after = win.rootAt(pt);
    return after && win.isAbove(after) ? 'elevated' : null;
  }

  /**
   * 按键、打字、粘贴之前调用（它们只能交给前台窗口）。前台是管理员窗口、又没有解锁服务那条通道时返回 'elevated'，否则 null
   */
  async function beforeKeys() {
    const fg = front();
    if (!fg) return null;
    if (await viaService(fg)) return null;
    note('keys:' + fg, `前台是管理员权限的窗口${describe(fg)}，手机的按键、文字进不去`);
    return 'elevated';
  }

  return { front, clear, needsService, beforePointer, beforeKeys };
}

/** 没有这层权限隔离的平台（macOS）用的：什么都不拦，接口和 createElevatedFront 返回的一样 */
const NO_ELEVATED = Object.freeze({
  front: () => 0,
  clear: async () => true,
  needsService: () => false,
  beforePointer: async () => null,
  beforeKeys: async () => null,
});

module.exports = { createElevatedFront, NO_ELEVATED, ESCAPE_TIMEOUT_MS, RETRY_AFTER_MS };
