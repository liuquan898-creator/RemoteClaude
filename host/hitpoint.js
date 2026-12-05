'use strict';

/**
 * 看单个会话窗口时鼠标的落点（被控端 0.9.40 起单拎出来，docs/05 2.52）。
 *
 * 手机给的是窗口里的归一化坐标。注入之前换成屏幕坐标，并核对那一点最上层就是目标窗口（或它弹出的菜单、对话框）：
 * 防止点到盖在上面的别的程序、别的会话。这个核对一直在被控端主进程里做，这里不放松它，核对不过照样不注入。
 *
 * 多出来的只有一件事：目标窗口已经在前台、落点却被别的窗口盖着时，先把目标提到最上面（不激活、不动位置）再核对。
 * 平常切前台会把窗口带到最上面，前台窗口还被盖着只有一种来历：别的窗口**不抢前台**地落到了它上面（不激活地还原、
 * 弹出来）。0.9.39 以前挪开管理员窗口时就会这样（elevated.js）：被控端自己的窗口最后才还原，落在刚切到前台的会话
 * 窗口上面，之后在会话窗口中间点哪儿都报"被挡住"，一直到前台换过一次。以前遇到这种情况只能报错，因为
 * ensureFront 看到"前台已经是它"就什么都不做。提不上来的（置顶的窗口）还是报被挡住。
 */

/** 提到最上面以后最多等这么久（提是异步的，要目标窗口的线程处理了才算数） */
const RAISE_WAIT_MS = 200;
const RAISE_POLL_MS = 20;
const LOG_EVERY_MS = 60000;

/**
 * @param {object} deps
 * @param {object} deps.native toScreen(hwnd, x, y)、pointHitsWindow(pt, hwnd)、isFront(hwnd)、rootWindowAt(pt)、
 *   windowTitle(hwnd)、windowExeName(hwnd)；raiseToTop(hwnd) 没有的平台（macOS）只核对、不提
 * @param {(ms: number) => Promise<void>} deps.sleep
 * @param {(msg: string) => void} [deps.log]
 * @param {() => number} [deps.now]
 */
function createHitPoint({ native, sleep, log = () => {}, now = Date.now }) {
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
    if (!hwnd) return '屏幕外';
    const title = typeof native.windowTitle === 'function' ? native.windowTitle(hwnd) : '';
    const exe = typeof native.windowExeName === 'function' ? native.windowExeName(hwnd) : '';
    return `「${title || '无标题'}」（${exe || '读不到进程'}）`;
  }

  /**
   * 调用前目标窗口已经在前台（ensureFront）。返回 { pt }：屏幕坐标，那一点最上层就是目标窗口，可以注入；
   * { error: 'covered' }：被挡住；{ error: 'front-failed' }：等的这一会儿目标不在前台了
   */
  async function resolve(hwnd, x, y) {
    let pt = native.toScreen(hwnd, x, y);
    if (pt && native.pointHitsWindow(pt, hwnd)) return { pt };
    const cover = pt && typeof native.rootWindowAt === 'function' ? native.rootWindowAt(pt) : 0;
    if (typeof native.raiseToTop !== 'function' || !native.raiseToTop(hwnd)) return { error: 'covered' };
    const deadline = now() + RAISE_WAIT_MS;
    for (;;) {
      await sleep(RAISE_POLL_MS);
      if (!native.isFront(hwnd)) return { error: 'front-failed' };
      pt = native.toScreen(hwnd, x, y);
      if (pt && native.pointHitsWindow(pt, hwnd)) {
        note('raised:' + cover, `会话窗口在前台，落点却被${describe(cover)}盖着：把会话窗口提到了最上面`);
        return { pt };
      }
      if (now() >= deadline) {
        const top = pt && typeof native.rootWindowAt === 'function' ? native.rootWindowAt(pt) : 0;
        note('covered:' + top, `会话窗口在前台，落点被${describe(top)}挡着，提到最上面也没用（置顶的窗口？）：这次点击不注入`);
        return { error: 'covered' };
      }
    }
  }

  return { resolve };
}

module.exports = { createHitPoint, RAISE_WAIT_MS, RAISE_POLL_MS };
