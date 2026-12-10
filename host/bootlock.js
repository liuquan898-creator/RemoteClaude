'use strict';
/**
 * 开机自动登录后锁屏：Windows 设成开机自动登录时，被控端一启动就把电脑锁上。
 * 这样被 Windows 更新自动重启后，不用有人在电脑前登录被控端也能起来，桌面又不会一直敞着；手机上再通过解锁服务（docs/06）解锁。
 *
 * 配置文件里写 "lockOnBoot": true 才打开，默认关（本来就故意用着自动登录的人，升级后不能突然每次开机都被锁）。
 * 下面这些都满足才锁：
 *   - Windows 版；
 *   - Windows 开着开机自动登录（注册表 Winlogon 的 AutoAdminLogon 是 "1"）；
 *   - 这次启动离当前登录会话的登录时刻不超过 MAX_SINCE_LOGON_MS（被控端是登录后开机自启的，晚于这个多半是用户手动打开的）；
 *   - 现在没锁着；
 *   - 这次登录还没锁过：锁过的登录时刻记在数据目录的 STATE_FILE 里，被控端自动升级重启、手动重开都不会再锁一次。
 *
 * 开发版（npm start）和另起的测试被控端（RC_HOST_PROFILE）不锁，要测时设 RC_BOOT_LOCK=1。
 *
 * 不依赖 Electron，测试里直接 require。
 */
const fs = require('fs');
const path = require('path');

/** 被控端启动离登录超过这么久就不锁 */
const MAX_SINCE_LOGON_MS = 180 * 1000;
/** 两个登录时刻相差不到这么多算同一次登录 */
const SAME_LOGON_MS = 5000;
/** 锁完隔这么久核对锁上没有 */
const VERIFY_DELAY_MS = 1500;
/** 记"已经为哪次登录锁过"的文件，在被控端数据目录里 */
const STATE_FILE = 'bootlock.json';

/**
 * 这次启动要不要锁屏。返回 { lock: true, sinceLogonMs } 或 { lock: false, reason, ... }，reason：
 *   'platform' 不是 Windows；'off' 配置里没打开；'dev' 开发版或测试被控端；'no-autologon' Windows 没开自动登录（带 autoLogon）；
 *   'no-logon-time' 取不到登录时刻；'too-late' 离登录太久（带 sinceLogonMs）；'already-locked' 已经锁着；'already-done' 这次登录锁过了
 * @param {object} o
 * @param {string} o.platform  process.platform
 * @param {boolean} o.enabled  配置里的 lockOnBoot
 * @param {boolean} o.packaged  是不是装好的正式版
 * @param {NodeJS.ProcessEnv} o.env
 * @param {string | null} o.autoLogon  AutoAdminLogon 的值，读不出来是 null
 * @param {number | null} o.logonTime  这次登录的时刻（Unix 毫秒），取不到是 null
 * @param {number} o.now
 * @param {boolean} o.locked  现在锁着没有
 * @param {number | null} o.lastLockedLogon  上次为哪个登录时刻锁过，没有是 null
 */
function decide({ platform, enabled, packaged, env, autoLogon, logonTime, now, locked, lastLockedLogon }) {
  if (platform !== 'win32') return { lock: false, reason: 'platform' };
  if (!enabled) return { lock: false, reason: 'off' };
  if ((!packaged || env.RC_HOST_PROFILE) && env.RC_BOOT_LOCK !== '1') return { lock: false, reason: 'dev' };
  if (autoLogon !== '1') return { lock: false, reason: 'no-autologon', autoLogon };
  if (typeof logonTime !== 'number' || !Number.isFinite(logonTime)) return { lock: false, reason: 'no-logon-time' };
  const sinceLogonMs = now - logonTime;
  if (sinceLogonMs > MAX_SINCE_LOGON_MS) return { lock: false, reason: 'too-late', sinceLogonMs };
  if (locked) return { lock: false, reason: 'already-locked', sinceLogonMs };
  if (typeof lastLockedLogon === 'number' && Math.abs(lastLockedLogon - logonTime) <= SAME_LOGON_MS) {
    return { lock: false, reason: 'already-done', sinceLogonMs };
  }
  return { lock: true, sinceLogonMs };
}

/** 上次为哪个登录时刻锁过（Unix 毫秒）。文件不存在、内容坏了都当没锁过，返回 null */
function readState(dir, { readFile = fs.readFileSync } = {}) {
  try {
    const v = JSON.parse(String(readFile(path.join(dir, STATE_FILE), 'utf8'))).logonTime;
    return typeof v === 'number' && Number.isFinite(v) ? v : null;
  } catch {
    return null;
  }
}

/** 记下"已经为这个登录时刻锁过"，写成了回 true */
function writeState(dir, logonTime, { now = Date.now(), writeFile = fs.writeFileSync, mkdir = fs.mkdirSync, log = () => {} } = {}) {
  try {
    mkdir(dir, { recursive: true });
    const body = { logonTime, logonAt: new Date(logonTime).toISOString(), lockedAt: new Date(now).toISOString() };
    writeFile(path.join(dir, STATE_FILE), JSON.stringify(body, null, 2) + '\n');
    return true;
  } catch (err) {
    log(`写不了 ${path.join(dir, STATE_FILE)}：${err.message}`);
    return false;
  }
}

/** decide 不锁时给日志看的原因；'platform'、'off' 不打日志，返回空串 */
function reasonText(r) {
  const sec = (ms) => Math.round(ms / 1000);
  switch (r.reason) {
    case 'dev':
      return '开发版或测试被控端（没打包、设了 RC_HOST_PROFILE）不锁屏，要测设 RC_BOOT_LOCK=1';
    case 'no-autologon':
      return `Windows 没开自动登录（AutoAdminLogon 是 ${r.autoLogon == null ? '读不出来' : JSON.stringify(r.autoLogon)}），不锁屏`;
    case 'no-logon-time':
      return '登录时刻取不到，不锁屏';
    case 'too-late':
      return `离登录已经 ${sec(r.sinceLogonMs)} 秒（超过 ${sec(MAX_SINCE_LOGON_MS)} 秒），不锁屏`;
    case 'already-locked':
      return '已经锁着，不用锁';
    case 'already-done':
      return '这次登录已经锁过，不再锁';
    default:
      return '';
  }
}

/**
 * 判断并执行。lockOnBoot 关着（或不是 Windows）时什么都不读、不打日志。锁屏在第一个 await 之前就调了，
 * 之后隔 VERIFY_DELAY_MS 核对一次，没锁上再锁一次。返回 decide 的结果，锁了的另带 locked（最后核对锁上没有）
 * @param {object} o
 * @param {string} o.platform
 * @param {boolean} o.enabled
 * @param {boolean} o.packaged
 * @param {NodeJS.ProcessEnv} o.env
 * @param {string} o.dir  被控端的数据目录
 * @param {{ autoAdminLogon: () => string | null, sessionLogonTime: () => number | null, isLocked: () => boolean, lockWorkStation: () => boolean }} o.win32
 * @param {() => number} [o.now]
 * @param {(ms: number) => Promise<void>} [o.sleep]
 * @param {(msg: string) => void} [o.log]
 * @param {{ readState?: typeof readState, writeState?: typeof writeState }} [o.state]
 */
async function run({
  platform,
  enabled,
  packaged,
  env,
  dir,
  win32,
  now = Date.now,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  log = () => {},
  state = {},
}) {
  const read = state.readState || readState;
  const write = state.writeState || writeState;
  const base = { platform, enabled, packaged, env };
  let r = decide({ ...base, autoLogon: null, logonTime: null, now: 0, locked: false, lastLockedLogon: null });
  if (r.reason === 'platform' || r.reason === 'off' || r.reason === 'dev') {
    if (r.reason === 'dev') log(reasonText(r));
    return r;
  }
  const safe = (fn, fallback) => {
    try {
      return fn();
    } catch {
      return fallback;
    }
  };
  const logonTime = safe(() => win32.sessionLogonTime(), null);
  r = decide({
    ...base,
    autoLogon: safe(() => win32.autoAdminLogon(), null),
    logonTime,
    now: now(),
    locked: safe(() => win32.isLocked(), false),
    lastLockedLogon: read(dir),
  });
  if (!r.lock) {
    log(reasonText(r));
    return r;
  }
  // 先记下再锁：记不下来也照样锁，只是被控端在 3 分钟内重开时会再锁一次
  write(dir, logonTime, { now: now(), log });
  const lockOnce = () => safe(() => win32.lockWorkStation(), false);
  const ok = lockOnce();
  log(`登录后 ${Math.round(r.sinceLogonMs / 1000)} 秒，锁屏${ok ? '' : '（LockWorkStation 返回失败）'}`);
  await sleep(VERIFY_DELAY_MS);
  if (safe(() => win32.isLocked(), false)) {
    log('已锁上');
    return { ...r, locked: true };
  }
  log('没锁上，再锁一次');
  lockOnce();
  await sleep(VERIFY_DELAY_MS);
  const locked = safe(() => win32.isLocked(), false);
  log(locked ? '已锁上' : '还是没锁上');
  return { ...r, locked };
}

module.exports = { decide, readState, writeState, reasonText, run, MAX_SINCE_LOGON_MS, SAME_LOGON_MS, VERIFY_DELAY_MS, STATE_FILE };
