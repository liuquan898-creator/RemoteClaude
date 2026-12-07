'use strict';
/**
 * Mac 上从手机解锁（docs/12 第 3 节"从手机解锁"）。
 *
 * Windows 上密码交给以 SYSTEM 身份运行的解锁服务（docs/06）；Mac 的锁屏就在这个用户自己的图形会话里，
 * 被控端有辅助功能权限，可以直接往锁屏的密码框里输：叫醒显示器 → 指针原地动一下露出密码框 →
 * 一个字一个字地敲进去 → 回车 → 看屏幕解开没有。
 *
 * 对 main.js、lockstate.js 来说这就是一个"解锁服务"：createMacUnlockPipe 给的 request() 和 Windows 的
 * unlockpipe.js 一样收一行命令、回 { line } 或 { error }，只认这两条：
 *   STATUS          → OK locked=0/1（不带 attach、shade：Mac 上没有远程桌面接回、隐私屏）
 *   UNLOCK <base64> → OK，或者 ERR <码>（码同协议文档 4.6：not-locked、busy、rate-limited、no-logon-screen、still-locked、failed）
 * 别的命令（ATTACH、SHADE、虚拟屏……）回 { error: 'unsupported' }，和以前的替身一样。
 *
 * 安全上的几条：
 *   - 密码不写日志、不保存（记住密码是 main.js 的 unlockSecret，和 Windows 一样）。
 *   - 每敲一个字之前都看一眼屏幕还锁着、会话还在屏幕上：电脑前有人刚解开了，或者快速切换用户后屏幕上是别人的
 *     登录界面，就停下，免得把密码敲进别的程序、别人的密码框。
 *   - 15 分钟里失败 3 次就先不试了（rate-limited），和 Windows 的解锁服务一样，免得连着输错被系统加长等待。
 */

/** 15 分钟里最多失败几次 */
const MAX_FAILURES = 3;
const FAILURE_WINDOW_MS = 15 * 60 * 1000;
/** 叫醒显示器以后等锁屏界面出来 */
const WAKE_WAIT_MS = 1500;
/** 指针动了以后等密码框出来、拿到焦点 */
const FIELD_WAIT_MS = 700;
/** 两个字之间停一下，太快了锁屏会丢字 */
const CHAR_GAP_MS = 30;
/** 回车以后最多等这么久看解开没有（解锁动画一秒左右） */
const VERIFY_MS = 8000;
const CHECK_EVERY_MS = 250;
const MAX_PASSWORD = 256;

/**
 * @param {object} opts
 * @param {() => boolean} opts.isLocked        屏幕锁着没有（native.isLocked）
 * @param {() => boolean} opts.onConsole       这个用户的会话在不在屏幕上（native.sessionOnConsole）
 * @param {() => any} opts.wake                叫醒显示器（native.wakeDisplay）
 * @param {() => any} opts.nudge               指针原地动一下
 * @param {(ch: string) => boolean} opts.typeChar   敲一个字，发出去了返回 true
 * @param {() => boolean} opts.pressEnter      按回车，发出去了返回 true
 * @param {(ms: number) => Promise<void>} opts.sleep
 * @param {() => number} [opts.now]
 * @param {(msg: string) => void} [opts.log]
 */
function createMacUnlock(opts) {
  const { isLocked, onConsole, wake, nudge, typeChar, pressEnter, sleep } = opts;
  const now = opts.now || Date.now;
  const log = opts.log || (() => {});
  let failures = [];
  let busy = false;

  function recentFailures() {
    const t = now();
    failures = failures.filter((at) => t - at < FAILURE_WINDOW_MS);
    return failures.length;
  }

  /** 解锁。成功返回 null，否则返回错误码（协议文档 4.6） */
  async function unlock(password) {
    if (typeof password !== 'string' || !password || password.length > MAX_PASSWORD) return 'failed';
    if (busy) return 'busy';
    if (!isLocked()) return 'not-locked';
    if (recentFailures() >= MAX_FAILURES) {
      log(`15 分钟里已经失败 ${MAX_FAILURES} 次，先不试了`);
      return 'rate-limited';
    }
    if (!onConsole()) {
      log('屏幕上不是这个用户的锁屏（快速切换用户了？），没有输入密码');
      return 'no-logon-screen';
    }
    busy = true;
    try {
      wake();
      await sleep(WAKE_WAIT_MS);
      nudge();
      await sleep(FIELD_WAIT_MS);
      for (const ch of password) {
        if (!isLocked()) {
          log('输到一半屏幕已经解开了（电脑前有人解开的），停下没有接着输');
          return 'not-locked';
        }
        if (!onConsole()) {
          log('输到一半屏幕上换成了别人的登录界面，停下没有接着输');
          return 'no-logon-screen';
        }
        if (!typeChar(ch)) {
          log('输不进去：被控端没有辅助功能权限，或者系统不让注入');
          return 'failed';
        }
        await sleep(CHAR_GAP_MS);
      }
      if (!isLocked()) return 'not-locked';
      if (!pressEnter()) {
        log('按不了回车：被控端没有辅助功能权限，或者系统不让注入');
        return 'failed';
      }
      const until = now() + VERIFY_MS;
      while (now() < until) {
        await sleep(CHECK_EVERY_MS);
        if (!isLocked()) {
          failures = [];
          log('解开了');
          return null;
        }
      }
      failures.push(now());
      log(`输了密码、按了回车，屏幕还是锁着（15 分钟里第 ${failures.length} 次）：多半是密码不对`);
      return 'still-locked';
    } finally {
      busy = false;
    }
  }

  return { unlock };
}

/** UNLOCK 后面的 base64 → 密码；格式不对返回 '' */
function decodePassword(b64) {
  if (typeof b64 !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return '';
  return Buffer.from(b64, 'base64').toString('utf8');
}

/**
 * 给 main.js 当"解锁服务的管道"用（platform/darwin/index.js 的 createUnlockPipe）
 * @param {Parameters<typeof createMacUnlock>[0]} opts
 */
function createMacUnlockPipe(opts) {
  const unlocker = createMacUnlock(opts);
  async function request(line) {
    if (line === 'STATUS') return { line: `OK locked=${opts.isLocked() ? 1 : 0}` };
    if (typeof line === 'string' && line.startsWith('UNLOCK ')) {
      const code = await unlocker.unlock(decodePassword(line.slice('UNLOCK '.length)));
      return { line: code ? `ERR ${code}` : 'OK' };
    }
    return { error: 'unsupported' };
  }
  return { request };
}

module.exports = {
  createMacUnlock,
  createMacUnlockPipe,
  decodePassword,
  MAX_FAILURES,
  FAILURE_WINDOW_MS,
  VERIFY_MS,
};
