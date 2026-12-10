'use strict';
/**
 * 群组管理（AgentGroup）的一次性票据：手机 App 用自己的登录令牌换一张票据，带着它打开群组管理控制台；
 * 控制台的服务端（Hub）拿票据加共享密钥来兑换，得到账号的邮箱，就不用再输一遍密码。
 * 约定见 docs/03-protocol.md 第 1.8 节。
 *
 * 票据只存在内存里（存 sha256，不存原文），60 秒有效，只能兑换一次；服务器重启后没用掉的全部作废。
 * 票据、共享密钥、登录令牌都不进日志。
 */
const crypto = require('crypto');
const { AuthError } = require('./auth');
const { WindowCounter } = require('./ratelimit');

const TICKET_TTL_SEC = 60;
const AUDIENCE = 'agentgroup';
/** 票据的格式：32 字节随机数的 base64url 是 43 个字符；兑换时格式不对的直接当无效 */
const TICKET_RE = /^[A-Za-z0-9_-]{20,200}$/;

const sha256 = (s) => crypto.createHash('sha256').update(s).digest();

/** 和接口不存在时一模一样（http.js 里没有这个路由时的回应），没开通时用 */
const notFound = () => new AuthError(404, 'not-found', '接口不存在');
const badTicket = () => new AuthError(404, 'bad-ticket', '票据无效或已过期');

class TicketService {
  /**
   * @param {object} opts
   * @param {null | { url: string, secret: string }} opts.config 配置里的 agentGroup，没开通时为 null
   * @param {{ verifyToken(token: string, role: string): null | { userId: number, email: string } }} opts.auth
   * @param {object} opts.limits 见 config.js 的 DEFAULT_LIMITS
   */
  constructor({ config, auth, limits, log, now = Date.now }) {
    this.config = config || null;
    this.auth = auth;
    this.log = log || (() => {});
    this.now = now;
    this.maxPending = limits.ticketMaxPending;
    this.perUser = new WindowCounter(limits.ticketsPerUserPerMin, 60 * 1000, now);
    this.secretFailIp = new WindowCounter(limits.ticketSecretFailPerIp, limits.loginFailWindowMin * 60 * 1000, now);
    /**
     * sha256(票据) 的十六进制 -> 票据信息。所有票据有效期一样长，Map 按放进去的顺序排，所以过期的总在最前面
     * @type {Map<string, { email: string, audience: string, expiresAt: number }>}
     */
    this.pending = new Map();
    this.secretHash = this.config ? sha256(this.config.secret) : null;
  }

  get enabled() {
    return !!this.config;
  }

  /** 删掉过期的票据：从最前面删到第一张没过期的为止 */
  prune() {
    const t = this.now();
    for (const [k, v] of this.pending) {
      if (v.expiresAt > t) break;
      this.pending.delete(k);
    }
  }

  /**
   * 发票据：POST /api/auth/ticket，Authorization: Bearer <控制端的登录令牌>，请求体 { audience: "agentgroup" }
   * @returns {{ ticket: string, url: string, expiresIn: number }}
   */
  issue(token, body, ip) {
    if (!this.config) throw notFound();
    // 只认控制端（手机 App、网页）的令牌；电脑上被控端的令牌不行
    const session = this.auth.verifyToken(token, 'viewer');
    if (!session) throw new AuthError(401, 'unauthorized', '登录已过期，请重新登录');
    if (!body || body.audience !== AUDIENCE) throw new AuthError(400, 'bad-request', `audience 只能是 ${AUDIENCE}`);

    const wait = this.perUser.hit(String(session.userId));
    if (wait) throw new AuthError(429, 'too-many', `操作太频繁，请 ${wait} 秒后再试`, { retryAfter: wait });
    this.prune();
    if (this.pending.size >= this.maxPending) {
      this.log(`[群组管理] 没用掉的票据已有 ${this.pending.size} 张，暂不发新的`);
      throw new AuthError(429, 'too-many', `请求太多，请 ${TICKET_TTL_SEC} 秒后再试`, { retryAfter: TICKET_TTL_SEC });
    }

    const ticket = crypto.randomBytes(32).toString('base64url');
    this.pending.set(sha256(ticket).toString('hex'), {
      email: session.email,
      audience: AUDIENCE,
      expiresAt: this.now() + TICKET_TTL_SEC * 1000,
    });
    this.log(`[群组管理] ${session.email} 领了一张票据（${ip}）`);
    return { ticket, url: this.config.url, expiresIn: TICKET_TTL_SEC };
  }

  /**
   * 兑换票据：POST /api/auth/ticket/redeem，Authorization: Bearer <共享密钥>，请求体 { ticket, audience: "agentgroup" }。
   * 票据有效时先作废再返回邮箱；无效、过期、用过了、audience 不对一律 404 bad-ticket，不区分原因。
   * @returns {{ email: string }}
   */
  redeem(secret, body, ip) {
    if (!this.config) throw notFound();
    const locked = this.secretFailIp.blockedFor(ip);
    if (locked) throw new AuthError(429, 'too-many', `密钥错误次数太多，请 ${Math.ceil(locked / 60)} 分钟后再试`, { retryAfter: locked });
    // 恒定时间比较：两边都先做 sha256，长度一样
    const given = typeof secret === 'string' ? secret : '';
    if (!crypto.timingSafeEqual(sha256(given), this.secretHash)) {
      this.secretFailIp.hit(ip);
      this.log(`[群组管理] 兑换票据时共享密钥不对（${ip}）`);
      throw new AuthError(401, 'unauthorized', '密钥不对');
    }

    const ticket = body && typeof body.ticket === 'string' ? body.ticket : '';
    if (!TICKET_RE.test(ticket)) throw badTicket();
    const key = sha256(ticket).toString('hex');
    const entry = this.pending.get(key);
    // 找到了就先作废，不管后面核对得过核对不过：一张票据只能拿出来一次
    if (entry) this.pending.delete(key);
    if (!entry || entry.expiresAt <= this.now() || body.audience !== entry.audience) throw badTicket();
    this.log(`[群组管理] ${entry.email} 的票据已兑换（${ip}）`);
    return { email: entry.email };
  }

  cleanup() {
    this.prune();
    this.perUser.cleanup();
    this.secretFailIp.cleanup();
  }
}

module.exports = { TicketService, TICKET_TTL_SEC };
