'use strict';
/**
 * 隐私屏（docs/11 第 4.4 节）：让解锁服务在电脑的真显示器上盖黑幕、挡本地键鼠，被控端照常采集、操作 Claude。
 *
 * 0.9.33 起隐私屏是一个记在电脑上的开关（用户 2026-11-29 要求"记住上次是开还是关，直到我手动开关才变"）：
 *   - 只有手机上手动打开、关闭会改它，存在文件里，被控端重启也在。从没记过时按配置的默认值（默认开），
 *     旧版 App 第一次带着它的设置"解锁时打开隐私屏"来解锁时，拿那个设置当初值记下（forUnlock）；
 *   - 开着：从手机解锁前先盖好（解锁那一刻不露桌面）；手机不控制了（换电脑、退到后台、3 分钟没操作）也一直盖着，
 *     不锁屏。电脑锁着时手动打开只记下，下次从手机解锁时盖上；
 *   - 关着：撤掉黑幕（不锁屏），从手机解锁不盖；
 *   - 被控端退出（升级、关机）：end，先锁屏再撤，桌面一刻也不露出来。
 * 以前（0.9.32）是控制结束就先锁屏再撤、下次解锁按手机上的"解锁时打开隐私屏"重新决定，用户嫌它老是消失。
 *
 * 黑幕在着期间每 PING_MS 报一次平安（PING shade，和虚拟屏的分开记），服务 15 秒收不到就自己按 end 收尾，
 * 被控端崩了、撤没撤成功，都不会露出桌面。
 * 电脑前的人按了 Ctrl+Alt+Del：服务那边锁屏、撤黑幕，报平安的回应里 shade=0，这里跟着记成黑幕没了；开关不变，
 * 下次从手机解锁照样盖上。
 * 管道、读写开关的文件由调用方传入，测试里换成假的。
 */
const fs = require('fs');
const path = require('path');

const PING_MS = 2000;
// 各命令最多等多久：盖要等黑幕程序盖好、钩子装好（服务最多等 5 秒，没就绪再撤掉、最多 8 秒）；
// 撤要先锁屏、等锁屏通知，服务最多等 8 秒；报平安要比服务的 15 秒租约短得多
const TIMEOUT_MS = { 'SHADE ON': 15000, 'SHADE OFF': 12000, 'SHADE END': 12000, 'PING shade': 3000 };

/**
 * 读记下的开关。文件不在（从没记过）返回 null；读不出、内容不对记一笔，也当没记过
 * @returns {boolean|null}
 */
function readSetting(file, { readFileSync = fs.readFileSync, log = () => {} } = {}) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    if (err && err.code !== 'ENOENT') log(`读隐私屏开关失败（${err.message}），当没记过`);
    return null;
  }
  try {
    const v = JSON.parse(text);
    if (v && typeof v.on === 'boolean') return v.on;
  } catch {
    /* 下面一起记 */
  }
  log(`隐私屏开关的文件内容不对，当没记过：${file}`);
  return null;
}

/** 写下开关 */
function writeSetting(file, on, { writeFileSync = fs.writeFileSync, mkdirSync = fs.mkdirSync } = {}) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ on }) + '\n');
}

/**
 * @param {object} opts
 * @param {(line: string, timeoutMs: number) => Promise<{ line?: string, error?: string } | null>} opts.ask 问解锁服务
 * @param {(text: string) => void} opts.log
 * @param {boolean|null} [opts.initial] 记下的开关（readSetting 读出来的），null 是从没记过
 * @param {boolean} [opts.fallback] 从没记过时按这个（配置 privacyOnUnlock）
 * @param {(on: boolean) => void} [opts.store] 开关定下来、变了时写下来；抛异常只记日志，这次运行里照样按新的
 * @param {(on: boolean) => void} [opts.onChange] 开关变了以后调用（推给控制端）
 */
function createPrivacy({
  ask,
  log,
  initial = null,
  fallback = false,
  store = () => {},
  onChange = () => {},
  setTimer = setInterval,
  clearTimer = clearInterval,
  pingMs = PING_MS,
}) {
  let known = typeof initial === 'boolean'; // 开关记过没有（有 privacy.json）
  let wanted = known ? initial : !!fallback; // 开关
  let on = false; // 黑幕此刻盖着没有
  let pingTimer = null;
  let pinging = false;
  let removing = 0; // 排着、正在做的撤（off、end）有几个：这期间报平安回 shade=0 是自己撤的，不是有人按了 Ctrl+Alt+Del
  let queue = Promise.resolve();

  async function request(line) {
    const r = (await ask(line, TIMEOUT_MS[line])) || {};
    if (typeof r.line === 'string') return r.line;
    return 'ERR ' + (r.error || 'no-service');
  }

  /** 定下开关：变了、或者头一次定下来就写文件；变了才推 */
  function remember(next) {
    const changed = next !== wanted;
    if (!changed && known) return;
    wanted = next;
    known = true;
    try {
      store(next);
    } catch (err) {
      log(`记隐私屏开关没成功：${err.message}（这次运行里照样按${next ? '开' : '关'}，被控端重启后回到原来的）`);
    }
    if (changed) onChange(wanted);
  }

  /** 黑幕盖上、撤掉：盖着才报平安 */
  function set(next) {
    if (next === on) return;
    on = next;
    if (on && !pingTimer) {
      pingTimer = setTimer(() => {
        ping().catch(() => {});
      }, pingMs);
    } else if (!on && pingTimer) {
      clearTimer(pingTimer);
      pingTimer = null;
    }
  }

  async function ping() {
    if (pinging) return;
    pinging = true;
    try {
      const reply = await request('PING shade');
      if (on && removing === 0 && reply.startsWith('OK') && /\bshade=0\b/.test(reply)) {
        log(`电脑前有人按了 Ctrl+Alt+Del（或者弹了管理员确认框），电脑已锁屏，黑幕撤了${wanted ? '（开关还是开着，下次从手机解锁时再盖）' : ''}`);
        set(false);
      }
    } finally {
      pinging = false;
    }
  }

  /**
   * 一次只做一件：盖、撤都要和服务说话，后来的排队；撤是在轮到它时才看盖没盖（排在一个还没做完的"盖"后面时也能撤掉它）。
   * 撤没成功也不再报平安：服务 15 秒收不到就自己先锁屏再撤（看门狗），不能靠 PING 让黑幕一直留着
   */
  function run(line, after) {
    const removal = line !== 'SHADE ON';
    if (removal) removing++;
    queue = queue
      .then(async () => {
        if (removal && !on) return true;
        const reply = await request(line);
        if (reply === 'OK') {
          after();
          return true;
        }
        log(`${removal ? '撤隐私屏' : '盖隐私屏'}没成功：${reply}${removal ? '（解锁服务 15 秒后会自己锁屏、撤掉）' : ''}`);
        if (removal) set(false);
        return false;
      })
      .catch((err) => {
        log(`隐私屏出错：${err.message}`);
        if (removal) set(false);
        return false;
      })
      .finally(() => {
        if (removal) removing--;
      });
    return queue;
  }

  /** 盖上黑幕。返回是否盖上了 */
  function cover(reason) {
    return run('SHADE ON', () => {
      if (!on) log(`${reason}，盖上了隐私屏`);
      set(true);
    });
  }

  /** 只撤黑幕，不锁屏 */
  function off() {
    return run('SHADE OFF', () => {
      log('撤了隐私屏');
      set(false);
    });
  }

  return {
    cover,
    /**
     * 手机上手动打开、关闭（host-cmd 的 privacy）。返回做成了没有：
     *   - 打开：电脑锁着时只记下（解锁时盖）；没锁时先盖上，盖上了才记下，没盖上开关不变；
     *   - 关闭：先记下，黑幕盖着就撤掉。
     * @param {boolean} next
     * @param {boolean} locked 电脑现在锁着没有
     */
    async setWanted(next, locked) {
      if (next) {
        if (locked) {
          log('手机上打开了隐私屏，电脑锁着，下次从手机解锁时盖上');
          remember(true);
          return true;
        }
        const covered = await cover('手机上打开了隐私屏');
        if (covered) remember(true);
        return covered;
      }
      log('手机上关了隐私屏');
      remember(false);
      return off();
    },
    /**
     * 从手机解锁时这次要不要盖。legacy 是旧版 App（0.9.33 以前）在解锁请求里带的设置"解锁时打开隐私屏"，新 App 不带：
     *   - 电脑上还没记过开关：拿它当初值记下。升级上来时，原来在手机上关掉了的不会被强行打开；
     *   - false：这次不盖，开关不变。旧 App 锁着时菜单里没有隐私屏，黑幕盖不上一直回 privacy-failed 时，
     *     用户在旧 App 的设置里关掉就能解锁；
     *   - 别的：按开关。
     */
    forUnlock(legacy) {
      if (typeof legacy !== 'boolean') return wanted;
      if (!known) {
        log(`旧版 App 的设置"解锁时打开隐私屏"是${legacy ? '开' : '关'}，记成隐私屏的开关`);
        remember(legacy);
      }
      return legacy && wanted;
    },
    /** 被控端要退出了：先锁屏再撤黑幕。开关不变 */
    end() {
      return run('SHADE END', () => {
        log('被控端退出，锁了屏、撤了隐私屏');
        set(false);
      });
    },
    /** 黑幕此刻盖着没有 */
    isOn() {
      return on;
    },
    /** 记下的开关 */
    wanted() {
      return wanted;
    },
  };
}

/**
 * 从手机解锁（手输、用记下的密码、锁着时打开会话自动解），按需先盖隐私屏（docs/11 第 4.4 节）。返回给控制端的错误码，成功是 null。
 *   - want：开关开着、电脑上的解锁服务认 SHADE（旧版服务不认，调用方传 false，照常解锁）；
 *   - 要盖却没盖上：不解锁，回 privacy-failed（解锁那一刻会露出桌面）。手机上可以在菜单里关掉隐私屏再解；
 *   - 远程桌面断开、要先接回的（detached）：解锁前盖不了（会话不在电脑的显示器上），接回、解开以后再盖，那一下会露出桌面。
 * @param {{ want: boolean, detached: boolean, unlock: () => Promise<string|null>,
 *   shade: { cover: (reason: string) => Promise<boolean> } }} opts
 */
async function unlockWithPrivacy({ want, detached, unlock, shade }) {
  if (want && !detached) {
    const covered = await shade.cover('从手机解锁');
    if (!covered) return 'privacy-failed';
  }
  const code = await unlock();
  if (want && detached && !code) await shade.cover('从手机接回、解锁');
  return code;
}

module.exports = { createPrivacy, unlockWithPrivacy, readSetting, writeSetting, PING_MS };
