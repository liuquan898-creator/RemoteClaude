'use strict';
/**
 * 经解锁服务往管理员权限的窗口注入键鼠（被控端 0.9.39 起，docs/06"替被控端操作管理员窗口"、docs/02 坑 13）。
 *
 * 被控端是普通权限：前台或者落点是管理员权限的窗口（任务管理器、安装程序）时，系统把它注入的键鼠丢掉。
 * 解锁服务以 SYSTEM 身份运行，它注入的不受这个限制（ToDesk、TeamViewer 也是这么做的）。这里管和服务之间那条
 * 一直开着的连接（管道上的 INPUT 命令）：
 *
 *   ready()   要用了：已经连着返回 true；没连就连（核实对面是真的解锁服务，见 unlockpipe.js）。服务没装、是旧版、
 *             管理员没打开开关、锁屏，都返回 false，RETRY_AFTER_MS 里不再试；调用方照没有这条通道时那样处理
 *   send()    把一批输入（win32.js 的 mouseInput、tapInputs 这些的结果）写成一行发过去；没连着、写不进去返回 false
 *   isOpen()  现在连着没有（不会去连）
 *   close()   关掉。IDLE_CLOSE_MS 没用也会自己关：服务那边的注入程序跟着退出，不一直占着服务的一个槽位
 *
 * 什么时候走这条通道由 elevated.js 和 main.js 的 inject 决定；窗口白名单、前台校验这些都还在主进程里，这里只管送。
 * 一行的格式见 UnlockService.cs 的 InputRelay：m:dx:dy:mouseData:dwFlags、k:wVk:wScan:dwFlags，空格隔开。
 */

const IDLE_CLOSE_MS = 60000;
const RETRY_AFTER_MS = 10000;
const OPEN_TIMEOUT_MS = 3000;
/** 一行最多带这么多个事件（服务那边的上限也是它） */
const MAX_INPUTS = 64;
const INPUT_MOUSE = 0;
const INPUT_KEYBOARD = 1;

const REFUSAL_TEXT = {
  'ERR disabled': '这台电脑没有打开"操作管理员窗口"（在被控端窗口里打开，要管理员确认）',
  'ERR locked': '电脑锁屏了',
  'ERR busy': '解锁服务正忙（已经有一条注入通道，或者开得太频繁）',
  'ERR failed': '解锁服务不认识这条命令（旧版，要更新）或者启动注入程序失败',
  'not-found': '没装解锁服务',
  untrusted: '解锁服务没通过核实',
};

const int = (v) => (Number.isFinite(Number(v)) ? Math.trunc(Number(v)) : 0);

/** 一批输入写成若干行（每行最多 MAX_INPUTS 个事件）。有不认识的输入返回 null，一个都不发 */
function encode(inputs) {
  const tokens = [];
  for (const input of inputs || []) {
    if (!input || !input.u) return null;
    if (input.type === INPUT_MOUSE && input.u.mi) {
      const mi = input.u.mi;
      tokens.push(`m:${int(mi.dx)}:${int(mi.dy)}:${int(mi.mouseData) >>> 0}:${int(mi.dwFlags) >>> 0}`);
    } else if (input.type === INPUT_KEYBOARD && input.u.ki) {
      const ki = input.u.ki;
      tokens.push(`k:${int(ki.wVk) & 0xffff}:${int(ki.wScan) & 0xffff}:${int(ki.dwFlags) >>> 0}`);
    } else return null;
  }
  const lines = [];
  for (let i = 0; i < tokens.length; i += MAX_INPUTS) lines.push(tokens.slice(i, i + MAX_INPUTS).join(' '));
  return lines;
}

/**
 * @param {object} opts
 * @param {{ stream?: (line: string, timeoutMs: number) => Promise<any> }} opts.pipe  unlockpipe.js 的 createUnlockPipe 的结果（Mac 上的替身没有 stream）
 * @param {(msg: string) => void} [opts.log]
 * @param {() => number} [opts.now]
 * @param {(fn: () => void, ms: number) => any} [opts.setTimer]
 * @param {(t: any) => void} [opts.clearTimer]
 */
function createElevatedInput({ pipe, log = () => {}, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let conn = null;
  let opening = null;
  let failedAt = -Infinity;
  let lastRefusal = '';
  let idleTimer = null;

  function stopIdleTimer() {
    if (idleTimer !== null) clearTimer(idleTimer);
    idleTimer = null;
  }

  function touch() {
    stopIdleTimer();
    idleTimer = setTimer(() => {
      idleTimer = null;
      close('一分钟没用');
    }, IDLE_CLOSE_MS);
    if (idleTimer && typeof idleTimer.unref === 'function') idleTimer.unref();
  }

  function close(why) {
    stopIdleTimer();
    if (!conn) return;
    const c = conn;
    conn = null;
    try {
      c.close();
    } catch {
      /* 已经关了 */
    }
    if (why) log(`和解锁服务之间的注入通道关了（${why}）`);
  }

  async function open() {
    let r;
    try {
      r = await pipe.stream('INPUT', OPEN_TIMEOUT_MS);
    } catch (err) {
      r = { error: String((err && err.message) || err) };
    }
    if (r && typeof r.write === 'function') {
      conn = r;
      lastRefusal = '';
      touch();
      log('接上了解锁服务的注入通道：管理员窗口的键鼠经它注入');
      return true;
    }
    failedAt = now();
    const why = (r && (r.line || r.error)) || 'unknown';
    // 同一个原因只记一次，免得手机每点一下就刷一条
    if (why !== lastRefusal) log(`用不了解锁服务的注入通道：${REFUSAL_TEXT[why] || why}`);
    lastRefusal = why;
    return false;
  }

  function ready() {
    if (conn) return Promise.resolve(true);
    if (!pipe || typeof pipe.stream !== 'function') return Promise.resolve(false);
    if (opening) return opening;
    if (now() - failedAt < RETRY_AFTER_MS) return Promise.resolve(false);
    opening = open().finally(() => {
      opening = null;
    });
    return opening;
  }

  function send(inputs) {
    if (!conn) return false;
    const lines = encode(inputs);
    if (lines === null) return false;
    for (const line of lines) {
      if (!conn.write(Buffer.from(line + '\n', 'ascii'))) {
        failedAt = now();
        close('写不进去');
        return false;
      }
    }
    touch();
    return true;
  }

  return {
    ready,
    send,
    isOpen: () => !!conn,
    close: () => close(''),
    /** 上次没连上的原因（服务回的那一行或错误码），连着或者没试过是空串 */
    refusal: () => lastRefusal,
    /** 马上可以再试（管理员刚在被控端窗口里打开了开关） */
    retryNow: () => {
      failedAt = -Infinity;
    },
  };
}

module.exports = { createElevatedInput, encode, IDLE_CLOSE_MS, RETRY_AFTER_MS, MAX_INPUTS };
