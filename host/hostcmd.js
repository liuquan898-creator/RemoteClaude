'use strict';
/**
 * 不连画面的命令和电脑状态（协议文档 2.9）：控制端停在会话列表、没看任何窗口时，
 * 也能重排窗口、把会话提到最前、暂停或恢复平铺、锁定和解锁电脑、关机、重启，并且知道电脑是不是锁着。
 * 这些消息走信令通道（服务器转发），不依赖画面连接里的数据通道。
 *
 * 被控端页面用 <script> 直接加载（挂到 window.RcHostCmd），测试里用 require。
 */
(function (root) {
  /** 平铺操作，和数据通道上的 tile 消息（协议文档 4.7）是同一套 */
  const TILE_OPS = { arrange: '重排窗口', raise: '把所有会话提到最前', pause: '暂停自动平铺', resume: '恢复自动平铺' };

  /**
   * 推给控制端的电脑状态。key 是解锁密码用的公钥，还没生成好时不带。
   * lock.untrusted 只在是 true 时带：电脑上有解锁服务，但被控端核实不过（多半是旧版，要重新安装）
   */
  function stateMessage(to, lock, tile, key, privacy) {
    const msg = {
      type: 'host-state',
      to,
      lock: { locked: !!(lock && lock.locked), unlock: !!(lock && lock.unlock) },
      tile: { available: !!(tile && tile.available), paused: !!(tile && tile.paused) },
      // 隐私屏（docs/11 第 4.4 节，被控端 0.9.32 起）：0.9.33 起是电脑上记下的开关，0.9.32 是黑幕此刻在不在
      privacy: !!privacy,
    };
    if (lock && lock.untrusted && !lock.unlock) msg.lock.untrusted = true;
    // 有记下的解锁密码（docs/06"记住解锁密码"）：手机点"解锁"时先用它。只在是 true、解锁服务能用时带
    if (lock && lock.saved && lock.unlock) msg.lock.saved = true;
    if (key) msg.key = key;
    return msg;
  }

  /**
   * 执行控制端发来的一条 host-cmd。
   * @param {object} msg 服务器转发来的消息（带 from）
   * @param {{ tile: Function, lockNow: Function, unlockEnc: Function, shutdown: Function, restart: Function }} bridge 主进程的接口
   * @param {(text: string) => void} log
   * @param {{ fileLink?: (viewerId: string, req: string) => Promise<{ get: number } | string> }} [local] 页面进程自己做的事：
   *   fileLink 给这个控制端建一条文件连接（协议文档 4.10"不连画面下载"），发出的 offer 带上这次的 req；成了回 { get }，没成回错误码
   * @returns {Promise<object|null>} 要回给控制端的 host-cmd-result；命令没带 req 时不回，返回 null
   */
  async function run(msg, bridge, log, local) {
    const op = typeof msg.op === 'string' ? msg.op.slice(0, 20) : '';
    const req = typeof msg.req === 'string' ? msg.req.slice(0, 40) : '';
    const result = (ok, code, extra) => {
      if (!req) return null;
      const r = { type: 'host-cmd-result', to: msg.from, req, op, ok: !!ok, ...(ok && extra ? extra : {}) };
      if (!ok) r.code = code || 'failed';
      return r;
    };
    // 主进程回的是成没成（true、false），或者没成时的错误码：比如 macOS 上没有的功能回 mac-unsupported（docs/12）
    const outcome = (r, failCode) => (typeof r === 'string' && r ? result(false, r) : result(r, failCode));
    if (Object.prototype.hasOwnProperty.call(TILE_OPS, op)) {
      log(`控制端 ${msg.from} 要求${TILE_OPS[op]}`);
      // 平铺没在运行时主进程回 false
      return outcome(await bridge.tile(op), 'unavailable');
    }
    if (op === 'lock') {
      log(`控制端 ${msg.from} 锁定了电脑`);
      return outcome(await bridge.lockNow(), 'failed');
    }
    if (op === 'shutdown') {
      // 远程关机（被控端 0.9.49 起，协议文档 2.9）：必须带 req，没带的不执行。电脑锁着时一样能关。
      // 主进程回 true（系统接受了，或者已经在关机）、false，Mac 上回 mac-unsupported
      if (!req) return null;
      log(`控制端 ${msg.from} 要求关机`);
      return outcome(await bridge.shutdown(), 'failed');
    }
    if (op === 'restart') {
      // 远程重启（协议文档 2.9）：和关机一样，必须带 req，没带的不执行；电脑锁着时一样能重启。
      // 主进程回 true（系统接受了，或者已经在关机或重启）、false，Mac 上回 mac-unsupported
      if (!req) return null;
      log(`控制端 ${msg.from} 要求重启`);
      return outcome(await bridge.restart(), 'failed');
    }
    if (op === 'release') {
      // 手机离开了这台电脑、App 退到后台（docs/11 第 4.2 节）：不用等 3 分钟，马上关虚拟屏、不再防息屏
      log(`控制端 ${msg.from} 结束控制`);
      bridge.controlRelease(msg.from);
      return result(true);
    }
    if (op === 'privacy') {
      // 手机上开、关隐私屏（docs/11 第 4.4 节）：改电脑上记下的开关。开是盖黑幕、挡电脑前的键鼠（锁着时解锁那一下盖）；关只撤黑幕，不锁屏
      if (typeof msg.on !== 'boolean') return result(false, 'bad-request');
      log(`控制端 ${msg.from} ${msg.on ? '打开' : '关掉'}了隐私屏`);
      return outcome(await bridge.setPrivacy(msg.on), 'failed');
    }
    if (op === 'unlock') {
      // saved：用记下的密码解锁（docs/06"记住解锁密码"），不带密文
      const saved = msg.saved === true;
      log(`控制端 ${msg.from} 请求${saved ? '用记下的密码' : ''}解锁`);
      // 密文原样交给主进程，这里看不到密码
      // privacy：旧版 App 带的设置"解锁时打开隐私屏"（0.9.33 起的 App 不带，隐私屏按电脑上记下的开关，见 privacy.js 的 forUnlock）；
      // save：解开以后记不记住这次的密码。主进程只认 true、false，别的当没带
      const code = saved
        ? await bridge.unlockSaved(msg.privacy)
        : await bridge.unlockEnc(typeof msg.enc === 'string' ? msg.enc : '', msg.privacy, msg.save);
      log(code ? `解锁没有成功: ${code}` : '已从控制端解锁');
      return result(!code, code);
    }
    if (op === 'forget-password') {
      log(`控制端 ${msg.from} 要求忘掉记下的解锁密码`);
      return result(await bridge.forgetPassword());
    }
    // 新建环境（被控端 0.9.36 起，协议文档 2.9、docs/07 第 9 节）：手机上浏览电脑的文件夹、建文件夹，
    // 选好后在 Claude 里新建一个本地环境并在它下面新建会话。这三条都要 req（没有回执就没法用）
    if (op === 'list-dirs') {
      if (!req) return null;
      if (msg.path !== undefined && msg.path !== null && typeof msg.path !== 'string') return result(false, 'bad-request');
      // files：下载电脑上的文件时（协议文档 4.10，被控端 0.9.43 起）连文件一起列
      const r = await bridge.listDirs(msg.path || '', msg.files === true ? { files: true } : undefined);
      if (!r || !r.ok) return result(false, (r && r.code) || 'failed');
      const { ok, ...rest } = r;
      return result(true, null, rest);
    }
    if (op === 'mkdir') {
      if (!req) return null;
      if (typeof msg.path !== 'string' || typeof msg.name !== 'string') return result(false, 'bad-request');
      log(`控制端 ${msg.from} 在「${msg.path}」下新建文件夹「${msg.name}」`);
      const r = await bridge.makeDir(msg.path, msg.name);
      if (!r || !r.ok) {
        log(`新建文件夹没有成功: ${(r && r.code) || 'failed'}`);
        return result(false, (r && r.code) || 'failed');
      }
      return result(true, null, { path: r.path });
    }
    if (op === 'new-env') {
      if (!req) return null;
      if (typeof msg.folder !== 'string' || (msg.name !== undefined && typeof msg.name !== 'string')) return result(false, 'bad-request');
      log(`控制端 ${msg.from} 要在「${msg.folder}」新建环境${msg.trust === true ? '（已确认信任这个文件夹）' : ''}`);
      const r = await bridge.newEnv(msg.folder, msg.name || '', msg.trust === true);
      if (!r || !r.ok) {
        log(`新建环境没有成功: ${(r && r.code) || 'failed'}`);
        return result(false, (r && r.code) || 'failed');
      }
      return result(true, null, { hwnd: r.hwnd, title: r.title, env: r.env, envOk: !!r.envOk, trustPending: !!r.trustPending });
    }
    // 托管模式（协议文档 2.9、docs/09 第 12 节）：打开、关掉一个会话的托管，它的子会话跟着变。
    // 主进程回 true，或者没成时的错误码（not-found：没有这个会话）
    if (op === 'managed') {
      if (!req) return null;
      if (typeof msg.session !== 'string' || typeof msg.on !== 'boolean') return result(false, 'bad-request');
      log(`控制端 ${msg.from} ${msg.on ? '打开' : '关掉'}了会话 ${msg.session.slice(0, 80)} 的托管`);
      return outcome(await bridge.setManaged(msg.session, msg.on), 'failed');
    }
    // 不连画面下载（被控端 0.9.54 起，协议文档 4.10）：手机停在会话列表、没有画面连接时，为下载另建一条不带画面的连接。
    // 连接是页面进程建的（local.fileLink），offer 由它另发；这里只回成没成和下载上限。必须带 req
    if (op === 'file-link') {
      if (!req) return null;
      if (typeof msg.from !== 'string' || !local || typeof local.fileLink !== 'function') return result(false, 'failed');
      let r;
      try {
        r = await local.fileLink(msg.from, req);
      } catch (err) {
        log(`给控制端 ${msg.from} 建文件连接出错: ${err && err.message}`);
        return result(false, 'failed');
      }
      if (!r || typeof r !== 'object') return result(false, (typeof r === 'string' && r) || 'failed');
      return result(true, null, { get: Number(r.get) || 0 });
    }
    return result(false, 'bad-op');
  }

  const api = { TILE_OPS, stateMessage, run };
  root.RcHostCmd = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
