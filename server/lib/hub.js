'use strict';
/**
 * 信令转发：按账号把电脑（被控端）和控制端配对，只在同一账号内转发消息。
 * 消息约定见 docs/03-protocol.md 第 2 节。视频和输入走 WebRTC，不经过这里。
 */
const crypto = require('crypto');
const { WindowCounter } = require('./ratelimit');
const { normalizeMacs } = require('./wakers');

const PROTO = 2;
const AUTH_TIMEOUT_MS = 10 * 1000;
const VIEWER_MSG_LIMIT = 64 * 1024;
/** 开机器（协议 2.12）发来的消息只有回执，很短 */
const WAKER_MSG_LIMIT = 4 * 1024;
/** 控制端发给服务器自己的、和开机器有关的消息（不转发），协议 2.12 */
const WAKER_VIEWER_TYPES = new Set(['wake', 'waker-code', 'waker-remove']);
/** 电脑报自己的网卡地址（协议 2.12）：发给服务器自己，不转发 */
const WAKE_INFO_TYPE = 'wake-info';
/** 开机指令发给开机器以后最多等多久回执 */
const WAKE_TIMEOUT_MS = 10 * 1000;
/** 每个账号每小时最多开几次机、要几个配对码；每台电脑每小时最多改几次网卡地址 */
const MAX_WAKES_PER_HOUR = 60;
const MAX_WAKER_CODES_PER_HOUR = 10;
const MAX_MAC_WRITES_PER_HOUR = 60;
const VIEWER_TYPES = new Set(['list', 'select', 'answer', 'ice', 'stop', 'list-sessions', 'open-session', 'new-session', 'close-window', 'host-update', 'approval-answer', 'host-cmd']);
/** 控制端改电脑的备注名（协议 2.13）：发给服务器自己，不转发 */
const RENAME_TYPE = 'host-rename';
const MAX_REMARK_LEN = 32;
const MAX_RENAMES_PER_HOUR = 60;
/** 控制端发给服务器自己的消息（不转发），协议 2.10 */
const PUSH_TYPES = new Set(['push-register', 'push-unregister']);
/**
 * 虚拟控制端的编号。账号登记了推送令牌时，服务器对电脑说有这么一个控制端连着（viewer-join），
 * 电脑就会像对真的控制端一样把 approvals 发给它，手机 App 没开着时服务器也能看到新审批、发推送。
 * 发给它的消息服务器收下、不转发。真的控制端编号是 12 位十六进制，不会和它撞。
 */
const PUSH_VIEWER_ID = 'push';
/**
 * 电脑记下的解锁密码的密文（docs/06"记住解锁密码"）：电脑发给服务器自己的消息，不转发。
 * 密文是电脑用 Windows DPAPI 加密的，服务器解不开；Base64 之后一般一千多个字符
 */
const SECRET_TYPE = 'unlock-secret';
const MAX_SECRET_LEN = 4096;
/**
 * 每台电脑每小时最多存、删几次（正常只在解锁成功时存一次），最多取几次（每次连上服务器取一次，网络不好时重连多）。
 * 分开算：重连得再勤也不会把存、删的次数用掉
 */
const MAX_SECRET_WRITES_PER_HOUR = 60;
const MAX_SECRET_READS_PER_HOUR = 600;
const HOST_TYPES = new Set(['windows', 'offer', 'ice', 'selected', 'error', 'window-closed', 'sessions', 'session-opened', 'session-failed', 'close-window-result', 'host-update-state', 'approvals', 'approval-result', 'host-state', 'host-cmd-result']);

/** 整理用户起的备注名：去掉控制字符和首尾空白，空串是不要备注名；不是文字、超过上限时返回 null */
function normalizeRemark(v) {
  if (typeof v !== 'string') return null;
  const name = v.replace(/\p{Cc}/gu, '').trim();
  return [...name].length <= MAX_REMARK_LEN ? name : null;
}

function send(ws, obj) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
}

class Hub {
  /**
   * @param {object} opts
   * @param {import('./auth').AuthService} opts.auth
   * @param {() => object[]} opts.iceServers 每次鉴权成功时调用，签发新的 TURN 临时凭据
   * @param {import('./push').PushGroup} [opts.push] 推送（华为、网页）；不给或都没开时不推送
   * @param {string} [opts.webPushKey] 网页推送的公钥：控制端的 auth-ok 带上，网页拿它向浏览器订阅；没开时为空
   * @param {import('./store').Store} [opts.store] 存电脑记下的解锁密码的密文、电脑报来的网卡地址；不给时回 unsupported
   * @param {import('./wakers').WakerService} [opts.wakers] 开机器（协议 2.12）；不给时不认开机器
   * @param {number} [opts.wakeTimeoutMs] 开机指令等开机器回执的时间，测试里调短
   * @param {boolean} [opts.agentGroup] 开通了群组管理（配置里有 agentGroup）：控制端的 auth-ok 带 agentGroup: true，App 据此显示入口
   */
  constructor({ auth, iceServers, limits, log, push = null, store = null, wakers = null, wakeTimeoutMs = WAKE_TIMEOUT_MS, now = Date.now, agentGroup = false, webPushKey = '' }) {
    this.auth = auth;
    this.store = store;
    this.wakers = wakers;
    this.wakeTimeoutMs = wakeTimeoutMs;
    this.agentGroup = !!agentGroup;
    this.webPushKey = webPushKey;
    this.now = now;
    this.secretWrites = new WindowCounter(MAX_SECRET_WRITES_PER_HOUR, 3600 * 1000, now);
    this.secretReads = new WindowCounter(MAX_SECRET_READS_PER_HOUR, 3600 * 1000, now);
    this.wakeHits = new WindowCounter(MAX_WAKES_PER_HOUR, 3600 * 1000, now);
    this.wakerCodeHits = new WindowCounter(MAX_WAKER_CODES_PER_HOUR, 3600 * 1000, now);
    this.macWrites = new WindowCounter(MAX_MAC_WRITES_PER_HOUR, 3600 * 1000, now);
    this.renameHits = new WindowCounter(MAX_RENAMES_PER_HOUR, 3600 * 1000, now);
    /** 发给开机器、还在等回执的开机指令：编号 -> { userId, hostId, reply, timer, left } */
    this.pendingWakes = new Map();
    this.push = push && push.enabled ? push : null;
    this.iceServers = iceServers;
    this.log = log || (() => {});
    this.authFails = new WindowCounter(limits.wsAuthFailPerIp, 15 * 60 * 1000, now);
    /** userId -> { hosts: Map<hostId, ws>, viewers: Map<viewerId, ws>, wakers: Map<wakerId, ws>, pushViewer: boolean } */
    this.accounts = new Map();
  }

  account(userId) {
    let a = this.accounts.get(userId);
    if (!a) {
      a = { hosts: new Map(), viewers: new Map(), wakers: new Map(), pushViewer: false };
      this.accounts.set(userId, a);
    }
    return a;
  }

  /** 接管一条新的 WebSocket 连接 */
  attach(ws, ip) {
    ws.ctx = null;
    ws.isAlive = true;
    ws.on('pong', () => {
      ws.isAlive = true;
    });
    const timer = setTimeout(() => {
      if (!ws.ctx) ws.close(4001, 'auth timeout');
    }, AUTH_TIMEOUT_MS);

    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      if (ws.ctx && ws.ctx.role === 'viewer' && data.length > VIEWER_MSG_LIMIT) return;
      if (ws.ctx && ws.ctx.role === 'waker' && data.length > WAKER_MSG_LIMIT) return;
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;
      if (!ws.ctx) this.handleAuth(ws, ip, msg);
      else if (ws.ctx.role === 'host') this.fromHost(ws, msg);
      else if (ws.ctx.role === 'waker') this.fromWaker(ws, msg);
      else this.fromViewer(ws, msg);
    });

    ws.on('close', () => {
      clearTimeout(timer);
      this.detach(ws);
    });
    ws.on('error', () => {});
  }

  fail(ws, ip, reason) {
    if (reason === 'bad-token') this.authFails.hit(ip);
    send(ws, { type: 'auth-fail', reason });
    ws.close(4003, 'auth failed');
  }

  handleAuth(ws, ip, msg) {
    if (msg.type === 'pair') return this.handlePair(ws, ip, msg);
    if (msg.type !== 'auth') return;
    if (this.authFails.blockedFor(ip)) return this.fail(ws, ip, 'locked');
    if (msg.proto !== PROTO) return this.fail(ws, ip, 'bad-proto');
    if (msg.role === 'waker') {
      const w = this.wakers ? this.wakers.verify(msg.token) : null;
      if (!w) return this.fail(ws, ip, 'bad-token');
      return this.wakerOnline(ws, ip, w, msg);
    }
    const role = msg.role === 'host' ? 'host' : msg.role === 'viewer' ? 'viewer' : null;
    const session = role ? this.auth.verifyToken(msg.token, role) : null;
    if (!session) return this.fail(ws, ip, 'bad-token');

    const acc = this.account(session.userId);
    const client = typeof msg.client === 'string' ? msg.client.slice(0, 40) : '';

    if (role === 'host') {
      const hostId = session.deviceId;
      const old = acc.hosts.get(hostId);
      if (old && old !== ws) {
        send(old, { type: 'replaced' });
        old.ctx.replaced = true;
        old.close(4002, 'replaced');
      }
      ws.ctx = { role, userId: session.userId, tokenId: session.tokenId, hostId, email: session.email };
      // 每次连上（含顶掉还没断开的旧连接）：收到这次连接的非空列表之前，空列表不拿来撤回通知（被控端刚启动时会先发一份空列表）
      if (this.push) {
        try {
          this.push.hostOnline(session.userId, hostId);
        } catch (err) {
          this.log(`[push] 处理电脑 ${hostId} 上线出错: ${err && err.message}`);
        }
      }
      // 先对已经在线的电脑同步虚拟控制端，再把这台加进去：这台从 auth-ok 的 viewers 里得知
      const pushViewer = this.syncPushViewer(session.userId);
      acc.hosts.set(hostId, ws);
      this.log(`[host] ${session.email} 的电脑「${session.deviceName}」已上线 ${ip} ${client}`);
      send(ws, {
        type: 'auth-ok',
        role: 'host',
        hostId,
        email: session.email,
        iceServers: this.iceServers(),
        viewers: [...acc.viewers.keys(), ...(pushViewer ? [PUSH_VIEWER_ID] : [])],
      });
      this.broadcastHosts(session.userId);
      return;
    }

    const id = crypto.randomBytes(6).toString('hex');
    ws.ctx = { role, userId: session.userId, tokenId: session.tokenId, id, email: session.email };
    acc.viewers.set(id, ws);
    this.log(`[viewer ${id}] ${session.email} 的「${session.deviceName}」已连接 ${ip} ${client}`);
    send(ws, {
      type: 'auth-ok',
      role: 'viewer',
      id,
      email: session.email,
      iceServers: this.iceServers(),
      hosts: this.hostList(session.userId),
      wakers: this.wakerList(session.userId),
      // 只加字段：没开通时不带，和以前一模一样（协议 2.1）
      ...(this.agentGroup ? { agentGroup: true } : {}),
      ...(this.webPushKey ? { webPushKey: this.webPushKey } : {}),
    });
    for (const h of acc.hosts.values()) send(h, { type: 'viewer-join', id });
  }

  // ---------------------------------------------------------------- 开机器（协议 2.12）

  /** 开机器第一次连上：用配对码换令牌。成功后这条连接直接算已鉴权 */
  handlePair(ws, ip, msg) {
    const failPair = (reason) => {
      if (reason === 'bad-code') this.authFails.hit(ip);
      send(ws, { type: 'pair-fail', reason });
      ws.close(4003, 'pair failed');
    };
    if (this.authFails.blockedFor(ip)) return failPair('locked');
    if (msg.proto !== PROTO) return failPair('bad-proto');
    if (!this.wakers) return failPair('unsupported');
    const r = this.wakers.pair(msg.code, msg.deviceId, msg.deviceName);
    if (!r.ok) return failPair(r.reason);
    // 同一台开机器重新配对：原来的令牌已经作废，还连着的话断开
    if (r.revokedIds.length) this.revokeWakers(r.revokedIds, r.userId);
    this.log(`[waker] ${r.email} 配对了开机器「${r.name}」（${r.wakerId}）${ip}`);
    send(ws, { type: 'pair-ok', token: r.token, wakerId: r.wakerId, name: r.name });
    this.wakerOnline(ws, ip, r, msg);
  }

  /** @param {{ rowId: number, userId: number, email: string, wakerId: string, name: string }} w */
  wakerOnline(ws, ip, w, msg) {
    const acc = this.account(w.userId);
    const old = acc.wakers.get(w.wakerId);
    if (old && old !== ws) {
      send(old, { type: 'replaced' });
      old.ctx.replaced = true;
      old.close(4002, 'replaced');
    }
    ws.ctx = { role: 'waker', userId: w.userId, tokenId: w.rowId, wakerId: w.wakerId, name: w.name, email: w.email };
    acc.wakers.set(w.wakerId, ws);
    const client = typeof msg.client === 'string' ? msg.client.slice(0, 40) : '';
    this.log(`[waker] ${w.email} 的开机器「${w.name}」已上线 ${ip} ${client}`);
    send(ws, { type: 'auth-ok', role: 'waker', wakerId: w.wakerId, name: w.name });
    this.broadcastWakers(w.userId);
    this.broadcastHosts(w.userId);
  }

  /** 开机器发来的消息：只认开机指令的回执 */
  fromWaker(ws, msg) {
    if (msg.type !== 'wake-result') return;
    const req = typeof msg.req === 'string' ? msg.req : '';
    const p = this.pendingWakes.get(req);
    if (!p || p.userId !== ws.ctx.userId) return;
    if (msg.ok === true) {
      this.log(`[waker] 开机器「${ws.ctx.name}」发出了电脑 ${p.hostId} 的唤醒包`);
      this.finishWake(req, { ok: true, waker: ws.ctx.wakerId });
      return;
    }
    // 账号下有几台开机器就发了几份：都说没发出去才算失败
    p.left -= 1;
    if (p.left <= 0) this.finishWake(req, { ok: false, code: 'send-failed' });
  }

  finishWake(id, result) {
    const p = this.pendingWakes.get(id);
    if (!p) return;
    this.pendingWakes.delete(id);
    clearTimeout(p.timer);
    p.reply(result);
  }

  /** 控制端发给服务器的开机器消息：要配对码、移除开机器、开机 */
  wakerMessage(ws, msg) {
    const { userId } = ws.ctx;
    if (msg.type === 'waker-code') {
      if (!this.wakers) return send(ws, { type: 'waker-code', ok: false, error: 'unsupported' });
      const wait = this.wakerCodeHits.hit(String(userId));
      if (wait) return send(ws, { type: 'waker-code', ok: false, error: 'too-many', retryAfter: wait });
      const r = this.wakers.createCode(userId);
      this.log(`[waker] ${ws.ctx.email} 要了一个开机器配对码`);
      return send(ws, { type: 'waker-code', ok: true, code: r.code, expiresIn: r.expiresIn });
    }
    if (msg.type === 'waker-remove') {
      if (!this.wakers) return;
      const ids = this.wakers.remove(userId, typeof msg.id === 'string' ? msg.id : '');
      if (!ids.length) return send(ws, { type: 'wakers', wakers: this.wakerList(userId) });
      this.log(`[waker] ${ws.ctx.email} 移除了开机器 ${msg.id}`);
      return this.revokeWakers(ids, userId);
    }
    return this.wake(ws, msg);
  }

  /**
   * 开机：把电脑报过的网卡地址交给账号下所有在线的开机器，第一个回"发出去了"的算数。
   * 只回"唤醒包发出去了"，电脑开没开起来看它的被控端什么时候上线（hosts 消息）
   */
  wake(ws, msg) {
    const { userId } = ws.ctx;
    const hostId = typeof msg.host === 'string' ? msg.host : '';
    const req = typeof msg.req === 'string' && msg.req ? msg.req.slice(0, 40) : null;
    const reply = (extra) => send(ws, { type: 'wake-result', host: hostId, ...(req ? { req } : {}), ...extra });
    const acc = this.accounts.get(userId);
    if (!this.wakers || !this.store) return reply({ ok: false, code: 'unsupported' });
    if (!hostId || !this.auth.listHosts(userId).some((h) => h.id === hostId)) return reply({ ok: false, code: 'no-host' });
    if (acc && acc.hosts.has(hostId)) return reply({ ok: false, code: 'online' });
    const macs = this.store.getHostMacs(userId, hostId);
    if (!macs || !macs.length) return reply({ ok: false, code: 'no-mac' });
    if (!acc || !acc.wakers.size) return reply({ ok: false, code: 'no-waker' });
    const wait = this.wakeHits.hit(String(userId));
    if (wait) return reply({ ok: false, code: 'rate-limited', retryAfter: wait });

    const id = crypto.randomBytes(6).toString('hex');
    const timer = setTimeout(() => this.finishWake(id, { ok: false, code: 'timeout' }), this.wakeTimeoutMs);
    if (timer.unref) timer.unref();
    this.pendingWakes.set(id, { userId, hostId, reply, timer, left: acc.wakers.size });
    this.log(`[waker] ${ws.ctx.email} 要开电脑 ${hostId}，发给 ${acc.wakers.size} 台开机器`);
    for (const w of acc.wakers.values()) send(w, { type: 'wake', req: id, host: hostId, macs });
  }

  /** 电脑报自己的网卡地址：有变化才存，存了就刷新控制端的电脑列表（能不能开机可能变了） */
  wakeInfo(ws, msg) {
    if (!this.store) return;
    const { userId, hostId } = ws.ctx;
    const macs = normalizeMacs(msg.macs);
    if (!macs) return;
    const old = this.store.getHostMacs(userId, hostId);
    if (old && JSON.stringify(old) === JSON.stringify(macs)) return;
    if (this.macWrites.hit(JSON.stringify([userId, hostId]))) return;
    this.store.putHostMacs(userId, hostId, macs, this.now());
    this.log(`[host] ${ws.ctx.email} 的电脑 ${hostId} 报了 ${macs.length} 个网卡地址`);
    this.broadcastHosts(userId);
  }

  /** 控制端改一台电脑的备注名（不在线的也能改），改完给账号下每个控制端发新的电脑列表。留空、和原名一样就是恢复原名 */
  renameHost(ws, msg) {
    const { userId } = ws.ctx;
    const hostId = typeof msg.host === 'string' ? msg.host : '';
    const reply = (extra) => send(ws, { type: 'host-rename-result', host: hostId, ...extra });
    const host = this.auth.listHosts(userId).find((h) => h.id === hostId);
    if (!host) return reply({ ok: false, code: 'no-host' });
    const name = normalizeRemark(msg.name);
    if (name === null) return reply({ ok: false, code: 'bad-name' });
    const wait = this.renameHits.hit(String(userId));
    if (wait) return reply({ ok: false, code: 'rate-limited', retryAfter: wait });
    const remark = name === host.name ? '' : name;
    if (remark) this.store.putHostRemark(userId, hostId, remark, this.now());
    else this.store.deleteHostRemark(userId, hostId);
    this.log(`[host] ${ws.ctx.email} ${remark ? `把电脑「${host.name}」的备注名改成「${remark}」` : `去掉了电脑「${host.name}」的备注名`}`);
    this.broadcastHosts(userId);
    reply({ ok: true, name: remark });
  }

  /** 账号下配对过的开机器，标出是否在线 */
  wakerList(userId) {
    if (!this.wakers) return [];
    const acc = this.accounts.get(userId);
    return this.wakers.list(userId).map((w) => ({ id: w.id, name: w.name, online: !!acc && acc.wakers.has(w.id) }));
  }

  broadcastWakers(userId) {
    const acc = this.accounts.get(userId);
    if (!acc || !acc.viewers.size) return;
    const wakers = this.wakerList(userId);
    for (const v of acc.viewers.values()) send(v, { type: 'wakers', wakers });
  }

  /** 开机器的令牌作废了（移除、重新配对、账号重置密码）：断开用它连着的连接，刷新列表 */
  revokeWakers(ids, userId) {
    const set = new Set(ids);
    const acc = this.accounts.get(userId);
    if (acc) {
      for (const [wakerId, ws] of [...acc.wakers]) {
        if (!set.has(ws.ctx.tokenId)) continue;
        // 先从表里拿掉：关闭是异步的，这里马上刷新的列表里就不该再有它
        acc.wakers.delete(wakerId);
        send(ws, { type: 'auth-fail', reason: 'revoked' });
        ws.close(4003, 'revoked');
      }
    }
    this.broadcastWakers(userId);
    this.broadcastHosts(userId);
  }

  fromViewer(ws, msg) {
    if (PUSH_TYPES.has(msg.type)) return this.pushMessage(ws, msg);
    if (WAKER_VIEWER_TYPES.has(msg.type)) return this.wakerMessage(ws, msg);
    if (msg.type === RENAME_TYPE) return this.renameHost(ws, msg);
    if (!VIEWER_TYPES.has(msg.type)) return;
    const acc = this.accounts.get(ws.ctx.userId);
    const hostId = typeof msg.host === 'string' ? msg.host : '';
    const host = acc && acc.hosts.get(hostId);
    if (!host) {
      send(ws, { type: 'error', code: 'host-offline', host: hostId });
      return;
    }
    send(host, { ...msg, from: ws.ctx.id });
  }

  /** push-register、push-unregister：服务器自己处理 */
  pushMessage(ws, msg) {
    const { userId, tokenId } = ws.ctx;
    if (msg.type === 'push-unregister') {
      if (this.push && this.push.unregister(userId, msg.token)) this.syncPushViewer(userId);
      return;
    }
    const platform = typeof msg.platform === 'string' ? msg.platform : '';
    const r = this.push ? this.push.register(userId, tokenId, platform, msg.token) : { ok: false, error: 'push-not-configured' };
    // 这个订阅已经失效，要换一个。带上是哪个：回到网页时它可能已经换过了
    const gone = { type: 'push-register-result', ok: false, error: 'gone', token: msg.token };
    if (r.error === 'gone') return send(ws, gone);
    send(ws, r.ok ? { type: 'push-register-result', ok: true } : { type: 'push-register-result', ok: false, error: r.error });
    if (!r.ok) return;
    if (r.previousUserId && r.previousUserId !== userId) this.syncPushViewer(r.previousUserId);
    this.syncPushViewer(userId);
    if (msg.test !== true) return;
    this.push.sendTest(userId, platform, msg.token).then((result) => {
      if (result !== 'gone') return;
      // 结果可能隔十几秒才来，网页这时也许已经重连过：发给这次登录现在连着的
      const acc = this.accounts.get(userId);
      if (acc) for (const v of acc.viewers.values()) if (v.ctx.tokenId === tokenId) send(v, gone);
    });
  }

  /**
   * 账号有没有推送令牌变了时，对在线的电脑报虚拟控制端上线或下线。返回现在该不该有它。
   * 电脑收到 viewer-join 会立即发一份 approvals 过来。登记令牌的那个控制端连上时电脑已经给它发过同一份，
   * 里面的审批那时就记为推送过了，所以这份一般不会引出旧审批的通知（例外是列表恰好在这之间变了，最多多一条）。
   */
  syncPushViewer(userId) {
    const want = !!this.push && this.push.hasTokens(userId);
    const acc = this.accounts.get(userId);
    if (!acc) return want;
    if (acc.pushViewer !== want) {
      acc.pushViewer = want;
      for (const h of acc.hosts.values()) send(h, { type: want ? 'viewer-join' : 'viewer-leave', id: PUSH_VIEWER_ID });
    }
    return want;
  }

  fromHost(ws, msg) {
    if (msg.type === SECRET_TYPE) return this.unlockSecret(ws, msg);
    if (msg.type === WAKE_INFO_TYPE) return this.wakeInfo(ws, msg);
    if (!HOST_TYPES.has(msg.type) || typeof msg.to !== 'string') return;
    // 电脑对每个控制端（含虚拟的）各发一份同样的列表；推过的不会再推，所以每份都交过去也没关系
    if (msg.type === 'approvals' && this.push) {
      try {
        this.push.onApprovals(ws.ctx.userId, ws.ctx.hostId, msg.list).catch(() => {});
      } catch (err) {
        this.log(`[push] 处理审批列表出错: ${err && err.message}`);
      }
    }
    const acc = this.accounts.get(ws.ctx.userId);
    const viewer = acc && acc.viewers.get(msg.to);
    if (!viewer) return;
    const { to, ...rest } = msg;
    send(viewer, { ...rest, host: ws.ctx.hostId });
  }

  /**
   * 电脑存、取、删自己记下的解锁密码的密文：{ type: 'unlock-secret', op: 'get'|'put'|'delete', blob? }，
   * 回 { type: 'unlock-secret', op, ok, blob?, error? }。只碰发消息的这台电脑自己那一条：
   * 账号和电脑编号来自它的登录令牌，不看消息里写了什么；控制端碰不到（fromViewer 不认这个类型）。日志里不写密文
   */
  unlockSecret(ws, msg) {
    const { userId, hostId } = ws.ctx;
    const op = typeof msg.op === 'string' ? msg.op : '';
    const reply = (extra) => send(ws, { type: SECRET_TYPE, op, ...extra });
    if (!this.store) return reply({ ok: false, error: 'unsupported' });
    if (op !== 'get' && op !== 'put' && op !== 'delete') return reply({ ok: false, error: 'bad-op' });
    if ((op === 'get' ? this.secretReads : this.secretWrites).hit(JSON.stringify([userId, hostId]))) {
      return reply({ ok: false, error: 'rate-limited' });
    }
    try {
      if (op === 'get') return reply({ ok: true, blob: this.store.getUnlockSecret(userId, hostId) });
      if (op === 'delete') {
        this.store.deleteUnlockSecret(userId, hostId);
        return reply({ ok: true });
      }
      const blob = msg.blob;
      if (typeof blob !== 'string' || !blob || blob.length > MAX_SECRET_LEN || !/^[A-Za-z0-9+/]+={0,2}$/.test(blob)) {
        return reply({ ok: false, error: 'bad-blob' });
      }
      this.store.putUnlockSecret(userId, hostId, blob, this.now());
      this.log(`[host] ${ws.ctx.email} 的电脑 ${hostId} 记下了解锁密码（密文）`);
      return reply({ ok: true });
    } catch (err) {
      this.log(`[host] 电脑 ${hostId} 的解锁密码 ${op} 失败: ${err && err.message}`);
      return reply({ ok: false, error: 'failed' });
    }
  }

  /**
   * 服务器要关了（app.close）：之后断开的连接不再刷新列表、不再碰数据库。
   * 连接的关闭事件是异步的，可能晚于数据库关闭才到
   */
  shutdown() {
    this.closed = true;
    for (const p of this.pendingWakes.values()) clearTimeout(p.timer);
    this.pendingWakes.clear();
  }

  detach(ws) {
    const ctx = ws.ctx;
    if (!ctx || this.closed) return;
    const acc = this.accounts.get(ctx.userId);
    if (!acc) return;
    if (ctx.role === 'host') {
      if (acc.hosts.get(ctx.hostId) === ws) {
        acc.hosts.delete(ctx.hostId);
        this.log(`[host] ${ctx.email} 的电脑 ${ctx.hostId} 已下线`);
        this.broadcastHosts(ctx.userId);
        // 只在这台电脑真的下线时（不是被自己的新连接顶掉的旧连接）：取消它等着的重推
        if (this.push) {
          try {
            this.push.hostGone(ctx.userId, ctx.hostId);
          } catch (err) {
            this.log(`[push] 取消电脑 ${ctx.hostId} 的重推出错: ${err && err.message}`);
          }
        }
      }
    } else if (ctx.role === 'waker') {
      if (acc.wakers.get(ctx.wakerId) === ws) {
        acc.wakers.delete(ctx.wakerId);
        this.log(`[waker] ${ctx.email} 的开机器「${ctx.name}」已下线`);
        this.broadcastWakers(ctx.userId);
        this.broadcastHosts(ctx.userId);
      }
    } else if (acc.viewers.get(ctx.id) === ws) {
      acc.viewers.delete(ctx.id);
      this.log(`[viewer ${ctx.id}] 已断开`);
      for (const h of acc.hosts.values()) send(h, { type: 'viewer-leave', id: ctx.id });
    }
    if (!acc.hosts.size && !acc.viewers.size && !acc.wakers.size) this.accounts.delete(ctx.userId);
  }

  /**
   * 账号下所有登录着的电脑，标出是否在线；在线的排在前面。
   * 能开机（报过网卡地址、账号下又有开机器在线，协议 2.12）的带 wake: true；不能开机的不带这个字段，原来的格式不变。
   * 起过备注名的（协议 2.13），name 直接换成备注名，各种控制端不用改就能显示；电脑自己的名字放在 realName 里
   */
  hostList(userId) {
    const acc = this.accounts.get(userId);
    const online = acc ? acc.hosts : new Map();
    const wakeable = acc && acc.wakers.size && this.store ? this.store.hostsWithMacs(userId) : null;
    const list = this.auth.listHosts(userId).map((h) => {
      const item = { id: h.id, name: h.remark || h.name, online: online.has(h.id) };
      if (h.remark) item.realName = h.name;
      if (wakeable && wakeable.has(h.id)) item.wake = true;
      return item;
    });
    list.sort((a, b) => Number(b.online) - Number(a.online));
    return list;
  }

  broadcastHosts(userId) {
    const acc = this.accounts.get(userId);
    if (!acc || !acc.viewers.size) return;
    const hosts = this.hostList(userId);
    for (const v of acc.viewers.values()) send(v, { type: 'hosts', hosts });
  }

  /**
   * 令牌被作废（退出登录、重置密码、同一设备重新登录）：断开用它连着的信令连接，
   * 并刷新这个账号的电脑列表。被控端退出时往往先断开连接、再通知服务器作废令牌，
   * 那时已经没有连接可断，但列表仍要刷新，否则控制端会一直看到一台"离线"的电脑。
   */
  revoke(tokenIds, userId) {
    const ids = new Set(tokenIds);
    const acc = this.accounts.get(userId);
    if (acc) {
      for (const ws of [...acc.hosts.values(), ...acc.viewers.values()]) {
        if (ids.has(ws.ctx.tokenId)) {
          send(ws, { type: 'auth-fail', reason: 'revoked' });
          ws.close(4003, 'revoked');
        }
      }
    }
    this.broadcastHosts(userId);
    // 推送令牌挂在登录令牌上，跟着删了
    this.syncPushViewer(userId);
  }

  /** 登录令牌过期被清理时，挂在上面的推送令牌也跟着删了：对在线的账号重新同步虚拟控制端 */
  syncAllPushViewers() {
    if (!this.push) return;
    for (const userId of [...this.accounts.keys()]) this.syncPushViewer(userId);
  }

  /** 心跳：清掉断网后没有正常关闭的连接 */
  heartbeat(clients) {
    for (const ws of clients) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
    this.authFails.cleanup();
    this.secretWrites.cleanup();
    this.secretReads.cleanup();
    this.wakeHits.cleanup();
    this.wakerCodeHits.cleanup();
    this.macWrites.cleanup();
    this.renameHits.cleanup();
  }
}

module.exports = { Hub, PROTO, PUSH_VIEWER_ID, WAKE_TIMEOUT_MS };
