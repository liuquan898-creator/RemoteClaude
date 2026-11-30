'use strict';
/**
 * 记住解锁密码（docs/06"记住解锁密码"，协议文档 2.9、4.6）：
 *   - 从手机手动输密码解开了电脑、手机说要记住时，用 Windows DPAPI（Electron 的 safeStorage）加密，
 *     密文存到服务器上这台电脑名下。这台电脑上不留，服务器解不开：两边各只有一半；
 *   - 被控端连上服务器时取回密文，放在内存里。手机要"用记下的密码解锁"时在这里解开，交给解锁服务；
 *   - 记下的密码不对了（解锁后还是锁着）就删掉，手机再让用户手动输。
 * 和服务器说话经页面的信令连接（send），服务器的回应由页面交回来（reply）。加密、解密由调用方传入，测试里换成假的。
 *
 * 回应和请求对不上号的情况：服务器在一条连接上按收到的顺序一条条回，所以 put 的回应按发出的顺序排队认领；
 * 连接断了（connectionLost），这条连接上还没回的就再也不会回了，排队的清掉，重连后取一次、以服务器上的为准。
 * 以前不清：存的时候正好断线（或者服务器还是旧版、不回），排着的那条永远认领不到，之后每条回应都错位一格，
 * 被控端重启以前再也记不住（2026-11-24 21:44 开发机上输对密码、勾了记住，之后三天从手机解锁成功好几次，日志里一次"记下了"都没有）。
 * 要删的没删成（断线、服务器出错）记着 deletePending，下次连上先删再取，取回来的也不认，免得删掉的密码又回来。
 */

/** 服务器收的密文最长多少（hub.js 的 MAX_SECRET_LEN） */
const MAX_BLOB = 4096;
const BLOB_RE = /^[A-Za-z0-9+/]+={0,2}$/;

/** 服务器回的错误码只取认得的样子，免得把奇怪的内容写进日志 */
function errorOf(msg) {
  const e = msg && typeof msg.error === 'string' ? msg.error : '';
  return /^[a-z-]{1,32}$/.test(e) ? e : 'failed';
}

/**
 * @param {object} opts
 * @param {(password: string) => string} opts.encrypt 加密成 Base64
 * @param {(blob: string) => string} opts.decrypt 解开；解不开时抛异常
 * @param {() => boolean} [opts.available] 这台电脑上能不能加密（safeStorage.isEncryptionAvailable）
 * @param {(msg: { op: string, blob?: string }) => boolean} opts.send 发给服务器（unlock-secret），没连着服务器、发不出去返回 false
 * @param {(text: string) => void} opts.log 不写密码、不写密文
 * @param {(saved: boolean) => void} [opts.onChange] 有没有记下的密码变了
 */
function createUnlockSecret({ encrypt, decrypt, available = () => true, send, log, onChange = () => {} }) {
  let blob = null; // 服务器上的密文：取回的、或者刚存上的
  /** 发了 put、服务器还没回的密文，按发出的顺序；forget 时作废（换成 null），回应来了照样认领、但不再算数 */
  let puts = [];
  /** 要删的还没确认删掉：下次连上先删，取回来的也不认 */
  let deletePending = false;
  /** 发了几次 get 还没回 */
  let gets = 0;

  function set(next) {
    const had = blob !== null;
    blob = next;
    if ((blob !== null) !== had) onChange(blob !== null);
  }

  function sendDelete() {
    deletePending = true;
    if (!send({ op: 'delete' })) log('没连着服务器，记下的解锁密码等下次连上再删');
  }

  /** 连上服务器以后：有没删成的先删；再取一次。这台电脑上没法加密就不取（取回来也解不开） */
  function fetch() {
    if (deletePending) sendDelete();
    if (!available()) return;
    if (send({ op: 'get' })) gets++;
  }

  /** 服务器的回应：{ op: 'get'|'put'|'delete', ok, blob?, error? } */
  function reply(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.op === 'get') {
      if (gets > 0) gets--;
      if (!msg.ok) return log(`取记下的解锁密码没成功：${errorOf(msg)}`);
      // 要删的还没删掉、或者取的时候本机又记了新的（还在等服务器回）：这份是旧的，不认
      if (deletePending || puts.some((p) => p !== null)) return;
      const got = typeof msg.blob === 'string' && msg.blob.length <= MAX_BLOB && BLOB_RE.test(msg.blob) ? msg.blob : null;
      set(got);
      return;
    }
    if (msg.op === 'put') {
      const mine = puts.shift();
      if (mine === undefined) return; // 不是这里发的（被控端重启前的）
      if (!msg.ok) return log(`记解锁密码没成功：${errorOf(msg)}`);
      // 存上了，原来没删成的那份也就被盖掉了。要等服务器确认：存的请求丢了的话，重连后还得先删。
      // 忘掉以前发的那条（mine 是 null）不算：服务器上它后面还排着删除，删除确认了才算删掉
      if (mine !== null) deletePending = false;
      // 后面还有更新的 put 在等：以最后一个为准
      if (mine === null || puts.length) return;
      set(mine);
      log('记下了这次的解锁密码（加密后存在服务器上，只有这台电脑解得开）');
      return;
    }
    if (msg.op === 'delete') {
      if (msg.ok) deletePending = false;
      else log(`删记下的解锁密码没成功：${errorOf(msg)}，下次连上再删`);
    }
  }

  function has() {
    return blob !== null;
  }

  /** 删掉记下的密码。服务器上有没有都发一次删除：内存里没有时（没取到）服务器上也可能有；没删成下次连上再删 */
  function forget(reason) {
    const had = blob !== null;
    puts = puts.map(() => null);
    set(null);
    sendDelete();
    log(had ? `删掉了记下的解锁密码（${reason}）` : `没有记下的解锁密码可删（${reason}）`);
  }

  /**
   * 解开记下的密码。没有、或者解不开（换了 Windows 用户、被控端的资料目录被清过）返回 null；解不开的顺手删掉
   */
  function take() {
    if (blob === null) return null;
    try {
      const password = decrypt(blob);
      if (typeof password === 'string' && password) return password;
    } catch (err) {
      log(`记下的解锁密码解不开：${err && err.message}`);
    }
    forget('解不开');
    return null;
  }

  /** 记下这次解开电脑的密码。返回发出去了没有（存没存上要等服务器回） */
  function remember(password) {
    if (typeof password !== 'string' || !password) return false;
    if (!available()) {
      log('这台电脑上没法加密（系统的数据保护不可用），不记解锁密码');
      return false;
    }
    let next;
    try {
      next = encrypt(password);
    } catch (err) {
      log(`加密解锁密码失败：${err && err.message}`);
      return false;
    }
    if (typeof next !== 'string' || !next || next.length > MAX_BLOB) {
      log('加密后的解锁密码太长，不记');
      return false;
    }
    if (!send({ op: 'put', blob: next })) {
      log('没连着服务器，这次的解锁密码没记下');
      return false;
    }
    puts.push(next);
    return true;
  }

  /** 和服务器的连接断了：还没回的存、取不会再有回应，清掉（要删的还记着，重连后先删） */
  function connectionLost() {
    puts = [];
    gets = 0;
  }

  return { fetch, reply, has, take, remember, forget, connectionLost };
}

/**
 * 手动输密码解开了电脑以后，按手机说的记住或忘掉（docs/06"记住解锁密码"）。
 * save 是 true：记住；false：手机上没勾"记住密码"，原来记下的也删掉；别的（旧版手机不带）：不动。没解开（code 不是 null）时什么都不做
 */
function afterManualUnlock(secret, code, password, save) {
  if (code) return;
  if (save === true) secret.remember(password);
  else if (save === false && secret.has()) secret.forget('手机上没勾“记住密码”');
}

/**
 * 用记下的密码解锁。没有记下的回 no-saved；解锁后还是锁着（密码改过了）就删掉、回 saved-wrong，手机让用户手动输。
 * 别的结果（rate-limited、privacy-failed、not-locked…）原样回，记下的密码留着
 * @param {(password: string) => Promise<string|null>} unlock 交给解锁服务（main.js 的 unlockWith），成功回 null
 */
async function unlockWithSaved(secret, unlock) {
  const password = secret.take();
  if (!password) return 'no-saved';
  const code = await unlock(password);
  if (code === 'still-locked') {
    secret.forget('记下的密码不对，电脑还是锁着');
    return 'saved-wrong';
  }
  return code;
}

/** 解锁服务说解开了以后，锁屏画面（LockApp）可能还在前台一小会儿，这期间切不了窗口：最多等这么久 */
const SETTLE_MS = 3000;
const SETTLE_STEP_MS = 200;

/**
 * 用记下的密码解锁：手机点了"解锁"、锁着时打开会话自动解的，共用正在做的那一次，不会一起输两遍密码
 * （Windows 和解锁服务都限制输错的次数）。
 * beforeOpen：锁着时手机要打开、新建会话或者看某个窗口，电脑记着解锁密码就先用它解开（用户 2026-11-29 要求）。
 * 返回现在能不能操作窗口了；没记密码、解锁服务用不了、记下的不对时返回 false，调用方照旧回"锁屏了"，
 * 手机上点"解锁"再手动输（记下的不对时已经删掉了，那时会弹输入框）。
 * @param {object} opts
 * @param {ReturnType<typeof createUnlockSecret>} opts.secret
 * @param {(password: string, legacyPrivacy?: boolean) => Promise<string|null>} opts.unlock 交给解锁服务（main.js 的 unlockWith），成功回 null
 * @param {() => boolean} opts.lockedNow 此刻能不能操作窗口（锁屏、远程桌面断开都算锁着）
 * @param {() => boolean} opts.canUnlock 解锁服务能不能解（装了、核实过）
 * @param {(text: string) => void} opts.log
 * @param {(ms: number) => Promise<void>} [opts.sleep]
 */
function createSavedUnlock({ secret, unlock, lockedNow, canUnlock, log, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  let running = null;

  /** @param {boolean} [legacyPrivacy] 旧版 App 带的"解锁时打开隐私屏"，原样交给 unlock；已经在解的那次照旧 */
  function once(legacyPrivacy) {
    if (!running) {
      running = unlockWithSaved(secret, (password) => unlock(password, legacyPrivacy)).finally(() => {
        running = null;
      });
    }
    return running;
  }

  /** @param {string} what 写日志用：要做什么 */
  async function beforeOpen(what) {
    if (!lockedNow()) return true;
    if (!secret.has() || !canUnlock()) return false;
    log(`电脑锁着，${what}前先用记下的密码解锁`);
    const code = await once();
    if (code) {
      // 正好有人在手动解锁（busy）、或者已经解开了（not-locked）：那边解开了就照做
      if (!lockedNow()) return true;
      log(`用记下的密码没解开（${code}），${what}没做`);
      return false;
    }
    for (let waited = 0; waited < SETTLE_MS && lockedNow(); waited += SETTLE_STEP_MS) await sleep(SETTLE_STEP_MS);
    return !lockedNow();
  }

  return { once, beforeOpen };
}

module.exports = { createUnlockSecret, afterManualUnlock, unlockWithSaved, createSavedUnlock, MAX_BLOB };
