'use strict';
/**
 * 推送：手机上的 App、网页没在运行时，有新的审批或提问也能收到系统通知（docs/09 第 10、13 节，协议 2.10）。
 * 接了两种：华为推送（HarmonyOS NEXT 的 App，platform 为 harmony，PushService），
 * 浏览器的标准推送（网页控制端，主要给 iPhone 用，platform 为 web，WebPushService）。两种各管各的令牌和推送记录。
 *
 *   - 控制端连上信令后发 push-register 登记推送令牌，存进数据库（store.js 的 push_tokens）。
 *   - 被控端推 approvals 时，hub 把列表交给 onApprovals：没推送过的审批，每条给账号下所有令牌发一条通知。
 *     推送过哪些记在 push_notified 表里，所以电脑重连、重发列表、服务器重启都不会再推一遍。
 *   - 对方服务器出错、流控、网络不通时，服务器自己隔一阵再推（retryLater）。
 *   - 推成了的审批记下推给了哪些令牌（只在内存里），之后它从这台电脑的列表里消失了（在电脑上处理了、手机上批了、
 *     会话结束了），就把手机通知栏里那条撤回（revokeGone）。电脑下线时列表没了不算处理掉，不撤；重连以后照着
 *     电脑发来的列表撤，但要等这次连上以后收到过非空的列表（被控端刚启动时会先发一份空列表）。
 *   - 推送、撤回失败只记日志，不影响信令。
 */
const crypto = require('crypto');
const { WindowCounter } = require('./ratelimit');
const { tokenTag } = require('./huawei-push');
const { parseSubscription, subscriptionTag } = require('./web-push');

const PLATFORMS = new Set(['harmony', 'web']);
const MAX_TOKENS_PER_USER = 10; // 华为测试消息每次最多 10 个令牌
const MAX_TOKEN_LEN = 512;
const MAX_ITEMS_PER_LIST = 100;
const MAX_ID_LEN = 64;
const NOTIFIED_KEEP_MS = 8 * 24 * 3600 * 1000; // 审批最长等 7 天
/**
 * 每个账号最多留几条推送记录，多了删最旧的，只为不让恶意账号把库写大。一条记录就是一次要人审批或回答的事，
 * 正常人在记录保留的 8 天里远到不了 5000 条；被删的是最旧的，那些审批早处理掉了，删了也不会引出重推。
 */
const MAX_NOTIFIED_PER_USER = 5000;
/**
 * 每个账号每分钟最多处理几份审批列表。电脑对每个控制端各发一份同样的列表，这些副本先去重、不算数（见 onApprovals），
 * 算数的只有变了的列表，而列表只在有审批出现或消失时才变，60 份对人来说绰绰有余。
 */
const MAX_LISTS_PER_MIN = 60;
/** 记着多少个已经失效的网页订阅 */
const MAX_DEAD_REMEMBERED = 1000;
/** 每个账号每小时最多发几条确认通知（网页打开通知时要的），不占审批的条数 */
const MAX_TESTS_PER_HOUR = 20;
/** 确认通知说订阅已经失效时，隔这么久再试一次才当真：谷歌对退了马上再订的地址，会先回几秒 410 才认（2026-12-25 实测） */
const FRESH_DEAD_RETRY_MS = 15 * 1000;
/** 暂时性失败后隔多久重推，最多重推这么多次 */
const RETRY_DELAYS_MS = [30 * 1000, 2 * 60 * 1000, 10 * 60 * 1000];
/** 电脑最近一份列表留多久不动就忘掉：重推时要看审批还在不在列表里，重推最多拖十几分钟 */
const LIST_KEEP_MS = 3600 * 1000;
/** 电脑下线多久以后忘掉它推成过的审批（不再撤回）：盖住一晚上的睡眠、被控端重启升级 */
const SHOWN_KEEP_MS = 24 * 3600 * 1000;
/**
 * 审批出现多久还没处理才推送（docs/09 第 10 节）：电脑前的人多半马上就在电脑上处理了，不用再响手机。
 * 配置 push.huawei.alertDelaySec 可以改，0 是一出现就推。限时的 Codex 钩子请求立即推送。
 */
const DEFAULT_ALERT_DELAY_SEC = 60;
/** "可能是配置不对"的警告（80300007）多久最多记一条 */
const CONFIG_WARN_EVERY_MS = 3600 * 1000;
const TITLE_MAX = 40;
const BODY_MAX = 100;
const PLAN_TOOLS = new Set(['ExitPlanMode', '计划']); // 插件把 ExitPlanMode 显示成"计划"

/** 合并空白、截到 max 个字符 */
function clip(text, max) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  const chars = [...s];
  return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : s;
}

/** 审批编号换成通知编号（0～2147483647）：同一条审批的通知互相覆盖 */
function notifyIdOf(approvalId) {
  return crypto.createHash('sha256').update(String(approvalId)).digest().readUInt32BE(0) & 0x7fffffff;
}

/** 旧版被控端用工具名标识提醒，可直接作答的问题卡也沿用这个工具名。 */
function isCodexNotice(item) {
  return item.provider === 'codex' && item.kind === 'ask' && item.codexCard !== true &&
    (typeof item.codexNotice === 'boolean' ? item.codexNotice : item.tool === '会话提醒');
}

/** 通知的标题和正文（showDetail 为 true 时用） */
function approvalText(item) {
  const app = item.provider === 'codex' ? 'Codex' : 'Claude';
  const tool = typeof item.tool === 'string' ? item.tool : '';
  let title;
  let detail;
  if (item.kind === 'ask') {
    title = isCodexNotice(item) ? 'Codex 会话提醒' : app + ' 有问题要问你';
    const q = Array.isArray(item.questions) && item.questions[0];
    detail = q && typeof q.question === 'string' ? q.question : '';
  } else {
    title = PLAN_TOOLS.has(tool) ? app + ' 要你审批计划' : clip(`${app} 要你审批：${tool || '工具调用'}`, TITLE_MAX);
    const p = Array.isArray(item.params) && item.params[0];
    detail = (typeof item.description === 'string' && item.description) || (p && typeof p.value === 'string' ? p.value : '');
  }
  const session = typeof item.title === 'string' ? clip(item.title, 40) : '';
  const body = clip(session && detail ? `${session}：${detail}` : session || detail || '打开 App 查看', BODY_MAX);
  return { title, body };
}

/** 不显示细节时的标题和正文：只按种类说有一条审批，不带工具名、会话名（窗口标题里可能有项目名）、命令和问题原文 */
function plainText(item) {
  const app = item.provider === 'codex' ? 'Codex' : 'Claude';
  let title = app + ' 要你审批';
  if (item.kind === 'ask') title = isCodexNotice(item) ? 'Codex 会话提醒' : app + ' 有问题要问你';
  else if (PLAN_TOOLS.has(item.tool)) title = app + ' 要你审批计划';
  return { title, body: '打开 App 查看' };
}

/** 列表里能用的审批：编号是不太长的字符串；同一编号只留第一条，最多 100 条 */
function validItems(list) {
  const seen = new Set();
  const out = [];
  for (const item of list.slice(0, MAX_ITEMS_PER_LIST)) {
    if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !item.id || item.id.length > MAX_ID_LEN) continue;
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

/** Codex 钩子只等手机 90 秒。桌面问题卡和普通提醒沿用配置的延迟，旧版被控端只标了工具名。 */
function isCodexHook(item) {
  if (item.provider !== 'codex' || typeof item.tool !== 'string' || !item.tool) return false;
  if (item.kind === 'permission') return true;
  return item.kind === 'ask' && item.codexCard !== true && !isCodexNotice(item);
}

/** 两份列表里的审批编号一样（items 已经按编号去过重） */
function sameIds(ids, items) {
  return ids.size === items.length && items.every((x) => ids.has(x.id));
}

const hostKey = (userId, hostId) => JSON.stringify([userId, hostId]);
const retryKey = (userId, hostId, approvalId) => JSON.stringify([userId, hostId, approvalId]);

/** 日志里的华为响应：里面出现的令牌换成前几位 */
function redact(text, tokens) {
  let out = String(text || '');
  for (const t of tokens) out = out.split(t).join(tokenTag(t));
  // 别的令牌（不该出现，以防万一）：30 位以上不带空白的串都只留前 6 位
  return clip(out.replace(/[A-Za-z0-9_+/=.:-]{30,}/g, (m) => tokenTag(m)), 200);
}

/** 这种结果是暂时的，值得下次再推：对方 5xx、流控 */
function transient(r) {
  return r.status >= 500 || r.status === 429 || r.code === '81000001' || r.code === '80300029';
}

/**
 * 推送要用的最少字段：标题、正文按 showDetail 算好并截短。推送中和等着重推时只留这个，
 * 不留整条审批——审批的文本字段没有长度上限（一帧信令最大 4MB），重推最多要等十几分钟。
 * @returns {{ id: string, kind: 'ask'|'permission', title: string, body: string }}
 */
function slimItem(item, showDetail) {
  const { title, body } = showDetail ? approvalText(item) : plainText(item);
  return { id: item.id, kind: item.kind === 'ask' ? 'ask' : 'permission', title, body };
}

/** 用 slimItem 的结果拼 payload.notification */
function notificationOf(slim, hostId, category) {
  return {
    category,
    title: slim.title,
    body: slim.body,
    clickAction: { actionType: 0, data: { approvalId: slim.id, hostId, kind: slim.kind } },
    notifyId: notifyIdOf(slim.id),
  };
}

/**
 * 华为推送的 payload.notification。点通知打开 App 首页，clickAction.data 带上审批编号和电脑编号，
 * App 在 want.parameters 里取（冷启动 onCreate、热启动 onNewWant）。
 * showDetail 默认 false：通知只说有一条审批，审批内容不经过华为服务器，也不出现在锁屏上。这是服务器级的开关，
 * 用户自己关不了，所以默认不带。
 */
function huaweiNotification(item, hostId, category, showDetail = false) {
  return notificationOf(slimItem(item, showDetail), hostId, category);
}

class PushService {
  /**
   * @param {object} opts
   * @param {import('./store').Store} opts.store
   * @param {ReturnType<import('./huawei-push').createHuaweiPushClient>|null} opts.huawei 没配置时为 null
   * @param {{ category?: string, testMessage?: boolean, ttl?: number, maxPerHour?: number, showDetail?: boolean, alertDelaySec?: number }} [opts.options]
   * @param {(...a:any[]) => void} [opts.log]
   * @param {() => number} [opts.now]
   * @param {{ setTimeout: Function, clearTimeout: Function }} [opts.timers] 重推用的定时器，测试里换成手动触发的
   */
  constructor({ store, huawei, options = {}, log, now = Date.now, timers = { setTimeout, clearTimeout } }) {
    this.platform = 'harmony';
    /** 一次登录只留最新的一个令牌 */
    this.onePerLogin = false;
    this.store = store;
    this.huawei = huawei || null;
    this.category = options.category || 'MARKETING';
    this.testMessage = options.testMessage !== false;
    this.ttl = Number(options.ttl) || 86400;
    this.log = log || (() => {});
    this.now = now;
    this.timers = timers;
    this.showDetail = options.showDetail === true;
    const delaySec = Number(options.alertDelaySec ?? DEFAULT_ALERT_DELAY_SEC);
    this.delayMs = Number.isFinite(delaySec) && delaySec > 0 ? delaySec * 1000 : 0;
    this.perHour = new WindowCounter(Number(options.maxPerHour) || 60, 3600 * 1000, now);
    // 撤回单独算：每条推成的审批最多撤一次，正常不会比推送多；只防万一
    this.revokeRate = new WindowCounter(this.perHour.limit, 3600 * 1000, now);
    this.registerRate = new WindowCounter(30, 60 * 1000, now); // 每个账号每分钟登记次数
    this.listRate = new WindowCounter(MAX_LISTS_PER_MIN, 60 * 1000, now); // 每个账号每分钟处理的列表份数
    this.closed = false;
    /** 令牌被删以后告诉 hub（它要决定还给不给电脑报"推送"这个虚拟控制端） */
    this.onTokensChanged = () => {};
    /** 正在发的推送，测试和关闭时用 */
    this.inflight = new Set();
    /**
     * 每台电脑最近一份列表：hostKey -> { ids, items, firstSeen, done, cappedUntil, at, trusted }。ids 是里面的审批编号（重推前看审批还在不在）；
     * items 是校验过的审批，firstSeen 是每条第一次出现在这台电脑的列表里的时间（满 delayMs 才推）；
     * done 表示这份已经处理完，同样的副本可以直接跳过；cappedUntil 不为 0 时，这份里有因为每小时上限没推的，
     * 到这个时间（上限的窗口过了）以后同样的副本要再处理一遍。
     * trusted 为 false 时不照着这份撤回：超过 100 条被截过（看不出后面的还在不在），或者是重连后还没发过非空列表时的空列表。
     * @type {Map<string, { ids: Set<string>, items: object[], firstSeen: Map<string, number>, done: boolean, cappedUntil: number, at: number, trusted: boolean }>}
     */
    this.lists = new Map();
    /** 等着审批满 delayMs 再处理的定时器：hostKey -> timer，每台电脑最多一个（定到最早到点的那条） */
    this.holds = new Map();
    /**
     * 等着重推的审批：retryKey -> { timer, userId, hostId, item }，item 是 slimItem 的结果。
     * @type {Map<string, { timer: any, userId: number, hostId: string, item: ReturnType<typeof slimItem> }>}
     */
    this.retries = new Map();
    /**
     * 推成了、还没撤的审批推给了哪些令牌：hostKey -> Map<审批编号, 令牌[]>，等它从电脑的列表里消失时撤回。
     * 没配 clientId（撤不了）时不记。电脑下线、重连都留着；下线满 SHOWN_KEEP_MS 还没回来就整台忘掉（cleanup）。
     * 每台电脑最多 MAX_ITEMS_PER_LIST 条，多了丢最早的（不撤）：平时每份可信的列表都会删掉不在的，只有列表一直被截过时才会多。
     * @type {Map<string, Map<string, string[]>>}
     */
    this.shown = new Map();
    /** 这次连上以后发过非空列表的电脑（hostKey）：只有它们发来的空列表才照着撤回 */
    this.armed = new Set();
    /** 下线了、还记着推成过的审批的电脑：hostKey -> 下线时间 */
    this.goneAt = new Map();
    /** 账号到了每小时上限时，日志记到什么时候为止不再记：userId -> 毫秒 */
    this.cappedLogged = new Map();
    /** 上次记"可能是配置不对"警告的时间 */
    this.configWarnedAt = null;
  }

  get enabled() {
    return !!this.huawei;
  }

  /** 控制端发来的令牌整理成存进数据库的样子；不能用时返回 null */
  parseToken(token) {
    return typeof token === 'string' && token && token.length <= MAX_TOKEN_LEN && /^[\x21-\x7e]+$/.test(token) ? token : null;
  }

  /** 推送服务说过这个令牌已经失效，不收 */
  isDead() {
    return false;
  }

  /** 日志里显示的令牌 */
  tagOf(token) {
    return tokenTag(token);
  }

  /** 审批在推送记录（push_notified 表）里的编号 */
  markId(approvalId) {
    return approvalId;
  }

  /** 能不能撤回通知（配了 clientId） */
  get canRevoke() {
    return !!this.huawei && typeof this.huawei.revoke === 'function';
  }

  /**
   * 登记推送令牌。
   * @returns {{ ok: true, previousUserId: number|null } | { ok: false, error: string }}
   */
  register(userId, authTokenId, platform, token) {
    if (!this.enabled) return { ok: false, error: 'push-not-configured' };
    if (platform !== this.platform) return { ok: false, error: 'bad-platform' };
    if (this.registerRate.hit(String(userId))) return { ok: false, error: 'rate-limited' };
    const value = this.parseToken(token);
    if (!value) return { ok: false, error: 'bad-token' };
    if (this.isDead(value)) return { ok: false, error: 'gone' };
    try {
      const { previousUserId } = this.store.putPushToken({
        token: value,
        platform,
        userId,
        authTokenId,
        now: this.now(),
        maxPerUser: MAX_TOKENS_PER_USER,
        onePerLogin: this.onePerLogin,
      });
      this.log(`[push] 账号 ${userId} 登记了 ${platform} 推送令牌 ${this.tagOf(value)}${previousUserId && previousUserId !== userId ? `（原属账号 ${previousUserId}）` : ''}`);
      return { ok: true, previousUserId };
    } catch (err) {
      this.log(`[push] 登记推送令牌失败: ${err.message}`);
      return { ok: false, error: 'failed' };
    }
  }

  /** 删掉本账号的一个令牌，返回是否删了 */
  unregister(userId, token) {
    const value = this.parseToken(token);
    if (!value) return false;
    try {
      const removed = this.store.deletePushTokenOfUser(value, userId, this.platform);
      if (removed) this.log(`[push] 账号 ${userId} 注销了推送令牌 ${this.tagOf(value)}`);
      return removed;
    } catch (err) {
      this.log(`[push] 注销推送令牌失败: ${err.message}`);
      return false;
    }
  }

  /** 账号下有没有能推的令牌 */
  hasTokens(userId) {
    if (!this.enabled) return false;
    try {
      return this.store.pushTokens(userId, this.platform).length > 0;
    } catch {
      return false;
    }
  }

  /**
   * 被控端推来一份等待中的审批列表。找出没推送过的，每条推一次。不抛异常。
   * 除限时的 Codex 钩子请求外，出现还不满 delayMs 的先不推，到点看它还在不在（见 process）。
   * 电脑对每个控制端（含虚拟的 push）各发一份同样的列表：和这台电脑上一份处理完的列表一样时直接跳过，
   * 不碰数据库，也不算进每分钟的份数。账号到了每小时推送上限时，列表只记下编号、不碰数据库，等窗口过了再处理。
   * 推成了的审批不在这份列表里了，就撤回它的通知（不受每分钟份数限制：只查内存，撤回次数也有上限）。
   * @returns {Promise<void>} 这一批推送、撤回都结束时 resolve（测试用；hub 不等）
   */
  onApprovals(userId, hostId, list) {
    if (!this.enabled || this.closed || !Array.isArray(list)) return Promise.resolve();
    const items = validItems(list);
    const key = hostKey(userId, hostId);
    // 放在跳过副本之前：重连后电脑发来和断开前一样的列表（副本）也算发过非空列表
    if (items.length) this.armed.add(key);
    const last = this.lists.get(key);
    const now = this.now();
    if (last && last.done && !(last.cappedUntil && last.cappedUntil <= now) && sameIds(last.ids, items)) return Promise.resolve();
    // 超限、出错没处理的也记下最新的编号：重推前看审批还在不在，要用最新的列表
    const firstSeen = new Map();
    for (const x of items) firstSeen.set(x.id, (last && last.firstSeen.get(x.id)) ?? now);
    // 照着这份撤回可不可信：超过 100 条被截过的看不出后面的还在不在；重连后头几份空列表可能是被控端还没读到审批
    const trusted = list.length <= MAX_ITEMS_PER_LIST && this.armed.has(key);
    const entry = { ids: new Set(items.map((x) => x.id)), items, firstSeen, done: false, cappedUntil: 0, at: now, trusted };
    this.lists.set(key, entry);
    const revoking = trusted ? this.revokeGone(userId, hostId, entry.ids) : Promise.resolve();
    const uk = String(userId);
    if (this.listRate.hit(uk)) {
      // 同一个窗口里只在刚超限那次记一条，免得刷屏
      if (this.listRate.count(uk) === MAX_LISTS_PER_MIN + 1) {
        this.log(`[push] 账号 ${userId} 一分钟内发来的审批列表超过 ${MAX_LISTS_PER_MIN} 份，这一分钟里余下的不处理`);
      }
      return revoking;
    }
    return Promise.all([revoking, this.process(userId, hostId, entry)]).then(() => {});
  }

  /**
   * 处理一台电脑最近的一份列表：到点的推（推过的 markFresh 会筛掉），没到点的定个时，
   * 到点拿那时最新的列表再处理一遍：还在就推；已经不在了（电脑上处理掉了），就不推。
   */
  process(userId, hostId, entry) {
    this.clearHold(userId, hostId);
    if (this.perHour.blockedFor(String(userId))) {
      // 这一小时推满了：新审批反正推不了，不记也不撤，窗口过了以后的副本会再处理
      entry.cappedUntil = this.noteCapped(userId);
      entry.done = true;
      return Promise.resolve();
    }
    const now = this.now();
    const due = [];
    let nextAt = Infinity;
    for (const item of entry.items) {
      const at = entry.firstSeen.get(item.id) + (isCodexHook(item) ? 0 : this.delayMs);
      if (at <= now) due.push(item);
      else nextAt = Math.min(nextAt, at);
    }
    if (nextAt !== Infinity) this.hold(userId, hostId, nextAt - now);
    const fresh = this.markFresh(userId, hostId, due);
    entry.done = !!fresh; // 数据库出错的，下一份同样的列表再处理
    if (!fresh) return Promise.resolve();
    return this.pushAll(userId, hostId, fresh);
  }

  /** ms 以后再处理这台电脑那时最新的列表 */
  hold(userId, hostId, ms) {
    const key = hostKey(userId, hostId);
    const timer = this.timers.setTimeout(() => {
      this.holds.delete(key);
      const entry = this.lists.get(key);
      if (!entry || this.closed) return Promise.resolve();
      // 定时器里抛出来的没人接，进程会退出：这里兜住
      return this.process(userId, hostId, entry).catch((err) => this.log(`[push] 到点处理审批列表出错: ${err && err.message}`));
    }, ms);
    if (timer && typeof timer.unref === 'function') timer.unref();
    this.holds.set(key, timer);
  }

  clearHold(userId, hostId) {
    const key = hostKey(userId, hostId);
    const timer = this.holds.get(key);
    if (timer === undefined) return;
    this.timers.clearTimeout(timer);
    this.holds.delete(key);
  }

  /** 把没推过的审批记下来，返回要推的；数据库出错时返回 null */
  markFresh(userId, hostId, items) {
    // 等着重推的归 retryLater 管：这里不记也不推，免得同一条推两遍
    const candidates = items.filter((x) => !this.retries.has(retryKey(userId, hostId, x.id)));
    if (!candidates.length) return [];
    try {
      const ids = this.store.markNotifiedBatch(userId, hostId, candidates.map((x) => this.markId(x.id)), this.now(), MAX_NOTIFIED_PER_USER);
      const fresh = new Set(ids);
      return candidates.filter((x) => fresh.has(this.markId(x.id)));
    } catch (err) {
      this.log(`[push] 处理审批列表失败: ${err.message}`);
      return null;
    }
  }

  /** 给账号下所有令牌推这几条 */
  pushAll(userId, hostId, items) {
    if (!items.length) return Promise.resolve();
    let tokens;
    try {
      tokens = this.store.pushTokens(userId, this.platform);
    } catch (err) {
      // 刚记下的撤掉、列表算没处理完：不然这几条永远不会推了
      this.log(`[push] 读推送令牌失败: ${err.message}`);
      for (const item of items) this.unmark(userId, hostId, item.id);
      this.reopen(userId, hostId);
      return Promise.resolve();
    }
    // 没有令牌时上面也记下了：之后登记的手机不会收到一串旧审批的通知
    if (!tokens.length) return Promise.resolve();
    const jobs = [];
    for (const item of items) {
      if (this.overHourly(userId, hostId, item.id)) continue;
      jobs.push(this.deliver(userId, hostId, tokens, slimItem(item, this.showDetail), 0));
    }
    return Promise.all(jobs).then(() => {});
  }

  /**
   * 账号这一小时推满了没有。推满了：这条撤掉记录、先不推；这台电脑的列表记下到什么时候为止推满，
   * 那之前同样的副本照旧跳过，之后的副本再处理（就会推它）。
   */
  overHourly(userId, hostId, approvalId) {
    if (!this.perHour.hit(String(userId))) return false;
    const until = this.noteCapped(userId);
    this.unmark(userId, hostId, approvalId);
    const last = this.lists.get(hostKey(userId, hostId));
    if (last) last.cappedUntil = until;
    return true;
  }

  /** 账号推满了，返回这个每小时窗口到什么时候结束；日志每个窗口只记一条 */
  noteCapped(userId) {
    const uk = String(userId);
    const now = this.now();
    const until = now + this.perHour.blockedFor(uk) * 1000;
    if (!(this.cappedLogged.get(uk) > now)) {
      this.cappedLogged.set(uk, until);
      this.log(`[push] 账号 ${userId} 一小时内推送超过 ${this.perHour.limit} 条，这一小时里余下的审批先不推，之后电脑再发列表时再推`);
    }
    return until;
  }

  /** 这台电脑最近的列表算没处理完：下一份同样的列表不跳过 */
  reopen(userId, hostId) {
    const last = this.lists.get(hostKey(userId, hostId));
    if (last) last.done = false;
  }

  /** 撤掉推送记录，返回撤掉了没有（出错、已经关闭时为 false） */
  unmark(userId, hostId, approvalId) {
    if (this.closed) return false;
    try {
      this.store.unmarkNotified(userId, hostId, this.markId(approvalId));
      return true;
    } catch (err) {
      this.log(`[push] 撤销审批 ${approvalId} 的推送记录失败: ${err.message}`);
      return false;
    }
  }

  /**
   * 推一条。attempt 是第几次重推，头一回推为 0。
   * @param {ReturnType<typeof slimItem>} item
   */
  deliver(userId, hostId, tokens, item, attempt) {
    const ctx = { userId, hostId, item, attempt, targets: tokens.slice(0, MAX_TOKENS_PER_USER), sentAt: this.now() };
    const job = Promise.resolve()
      .then(() => {
        const notification = notificationOf(item, hostId, this.category);
        return this.huawei.send(ctx.targets, notification, { testMessage: this.testMessage, ttl: this.ttl });
      })
      .then(
        (r) => this.onResult(ctx, r),
        (err) => {
          this.log(`[push] 审批 ${item.id} 推送出错: ${err && err.name === 'TimeoutError' ? '超时' : err && err.message}`);
          this.retryLater(userId, hostId, item, attempt); // 网络错误、超时
        }
      )
      .catch((err) => this.log(`[push] 处理审批 ${item.id} 的推送结果出错: ${err && err.message}`))
      .finally(() => this.inflight.delete(job));
    this.inflight.add(job);
    return job;
  }

  /**
   * 华为的回复：暂时性失败定时重推，无效令牌删掉，推成了记下推给了谁（之后撤回用）。
   * @returns {Promise<void>|void} 推的时候审批就已经处理掉了，要马上撤回时是撤回的 Promise
   */
  onResult({ userId, hostId, item, attempt, targets, sentAt }, r) {
    const msg = redact(r.msg, targets);
    if (!r.ok) {
      this.log(`[push] 审批 ${item.id} 推送失败: HTTP ${r.status} ${r.code} ${msg} requestId=${r.requestId}`);
      if (r.configSuspect) this.warnConfig();
      if (transient(r)) this.retryLater(userId, hostId, item, attempt);
    } else if (r.code !== '80000000') {
      this.log(`[push] 审批 ${item.id} 部分令牌没推到: ${msg}`);
    }
    if (r.deadTokens.length && !this.closed) {
      const n = this.store.deletePushTokens(r.deadTokens, userId, sentAt);
      this.log(`[push] 华为说令牌无效（${r.code}），删除账号 ${userId} 的 ${n} 个推送令牌: ${r.deadTokens.map(tokenTag).join(', ')}`);
      this.onTokensChanged(userId);
    }
    if (r.ok && this.canRevoke) return this.noteShown(userId, hostId, item.id, targets.filter((t) => !r.deadTokens.includes(t)));
  }

  /**
   * 一条审批推成了：记下推给了哪些令牌，等它从电脑的列表里消失时撤回。推送要一会儿，这期间它可能已经处理掉了：
   * 电脑最近的列表可信、里面又没有它，就马上撤。这期间电脑下线了（列表没了）、最近的列表不可信时先记下，看以后的列表。
   */
  noteShown(userId, hostId, approvalId, tokens) {
    if (this.closed || !tokens.length) return undefined;
    const key = hostKey(userId, hostId);
    const last = this.lists.get(key);
    if (last && last.trusted && !last.ids.has(approvalId)) return this.revoke(userId, approvalId, tokens);
    let shown = this.shown.get(key);
    if (!shown) this.shown.set(key, (shown = new Map()));
    shown.set(approvalId, [...new Set([...(shown.get(approvalId) || []), ...tokens])]);
    if (shown.size > MAX_ITEMS_PER_LIST) shown.delete(shown.keys().next().value); // 丢最早的，不撤
    return undefined;
  }

  /**
   * 电脑发来了新列表：推成了、但已经不在列表里的审批（在电脑上处理了、手机上批了、会话结束了），撤回它们的通知。
   * 每条只撤一次，撤完就忘掉。没推过的（推迟提醒等着时就处理掉了、推送失败的）本来就不在这里，不撤。
   * @param {Set<string>} ids 新列表里的审批编号（只传可信的列表，见 onApprovals）
   */
  revokeGone(userId, hostId, ids) {
    const key = hostKey(userId, hostId);
    const shown = this.shown.get(key);
    if (!shown) return Promise.resolve();
    const jobs = [];
    for (const [approvalId, tokens] of shown) {
      if (ids.has(approvalId)) continue;
      shown.delete(approvalId);
      jobs.push(this.revoke(userId, approvalId, tokens));
    }
    if (!shown.size) this.shown.delete(key);
    return Promise.all(jobs).then(() => {});
  }

  /** 撤回一条审批的通知。只试一次：失败只记日志，不重试，也不删令牌（推送那边会删）。不抛异常 */
  revoke(userId, approvalId, tokens) {
    if (this.closed) return Promise.resolve();
    const uk = String(userId);
    if (this.revokeRate.hit(uk)) {
      if (this.revokeRate.count(uk) === this.revokeRate.limit + 1) {
        this.log(`[push] 账号 ${userId} 一小时内撤回通知超过 ${this.revokeRate.limit} 次，这一小时里余下的不撤`);
      }
      return Promise.resolve();
    }
    const targets = tokens.slice(0, MAX_TOKENS_PER_USER);
    const tags = targets.map(tokenTag).join(', ');
    const job = Promise.resolve()
      .then(() => this.huawei.revoke(targets, notifyIdOf(approvalId)))
      .then(
        (r) => {
          if (r.ok) return this.log(`[push] 审批 ${approvalId} 已经处理掉了，撤回了它的通知: ${tags}`);
          // 80200001（JWT 和 Client ID 不是同一个项目）、80300002（不是应用级的 Client ID）、80300028（令牌和 Client ID 不是同一个应用）、404
          const badClient = ['80200001', '80300002', '80300028'].includes(r.code) || r.status === 404;
          const hint = badClient ? '（核对 push.huawei.clientId 是不是这个应用的 Client ID）' : r.status === 503 ? '（华为流控，不重试）' : '';
          return this.log(`[push] 撤回审批 ${approvalId} 的通知失败: HTTP ${r.status} ${r.code} ${redact(r.msg, targets)} requestId=${r.requestId}${hint}`);
        },
        (err) => this.log(`[push] 撤回审批 ${approvalId} 的通知出错: ${err && err.name === 'TimeoutError' ? '超时' : err && err.message}`)
      )
      .catch((err) => this.log(`[push] 处理审批 ${approvalId} 的撤回结果出错: ${err && err.message}`))
      .finally(() => this.inflight.delete(job));
    this.inflight.add(job);
    return job;
  }

  /** 80300007 但不确定是令牌失效：提示查配置，每小时最多一条 */
  warnConfig() {
    const now = this.now();
    if (this.configWarnedAt !== null && now - this.configWarnedAt < CONFIG_WARN_EVERY_MS) return;
    this.configWarnedAt = now;
    this.log(
      '[push] 警告: 华为说这些令牌全都无效（80300007），可这台服务器 24 小时内没推成功过，多半是配置不对，令牌先不删。' +
        '请核对 push.huawei.projectId、服务账号密钥文件和 App 包名是不是同一个 AppGallery Connect 项目下的同一个应用（这条警告每小时最多记一次）'
    );
  }

  /**
   * 暂时性失败（对方 5xx、流控、网络不通、超时）后隔一阵再推同一条，最多重推 RETRY_DELAYS_MS.length 次。
   * 被控端只在审批有变化时才重发列表，不能指望"下一份列表"来补推。
   *
   * 不重复、不漏推的做法：失败时立刻撤掉推送记录，等着重推的审批由这里管——onApprovals 跳过它们（不记也不推），
   * 下一份列表就不会把它当新的再推一遍；到点时记上（或者记录本来就在：上回撤销失败了）就推。
   * 等的这段时间数据库里没有它的记录，服务器要是重启了（定时器没了），电脑重连后发来的列表照样会推它。
   * 撤销失败时照样排重推：记录还在只影响"重启后补推"，等着的时候没有别人会推它，到点直接推，不会静默丢掉。
   * 重推都没成就放弃，等电脑下次发列表。
   * @param {ReturnType<typeof slimItem>} item
   */
  retryLater(userId, hostId, item, attempt) {
    if (this.closed) return;
    const unmarked = this.unmark(userId, hostId, item.id);
    const key = retryKey(userId, hostId, item.id);
    if (this.retries.has(key)) return;
    if (attempt >= RETRY_DELAYS_MS.length) {
      this.log(
        unmarked
          ? `[push] 审批 ${item.id} 重推 ${attempt} 次都没成，等电脑下次发列表时再推`
          : `[push] 审批 ${item.id} 重推 ${attempt} 次都没成，推送记录也撤不掉，这条不会再推了`
      );
      this.reopen(userId, hostId);
      return;
    }
    const timer = this.timers.setTimeout(() => {
      this.retries.delete(key);
      return this.retry(userId, hostId, item, attempt + 1);
    }, RETRY_DELAYS_MS[attempt]);
    if (timer && typeof timer.unref === 'function') timer.unref();
    this.retries.set(key, { timer, userId, hostId, item });
  }

  /** 到点重推。审批已经不在这台电脑最近的列表里（处理掉了，或者电脑下线了）就不推了 */
  retry(userId, hostId, item, attempt) {
    if (this.closed) return Promise.resolve();
    const last = this.lists.get(hostKey(userId, hostId));
    if (!last || !last.ids.has(item.id)) {
      this.log(`[push] 审批 ${item.id} 已经不在电脑的列表里了，不再重推`);
      return Promise.resolve();
    }
    let tokens;
    try {
      // 等着重推时 onApprovals 不记它，这里记不上只能是记录本来就在（上回撤销失败），也归这次重推
      this.store.markNotifiedBatch(userId, hostId, [this.markId(item.id)], this.now(), MAX_NOTIFIED_PER_USER);
      tokens = this.store.pushTokens(userId, this.platform);
    } catch (err) {
      this.log(`[push] 重推审批 ${item.id} 失败: ${err.message}`);
      this.unmark(userId, hostId, item.id);
      last.done = false; // 让下一份列表再试
      return Promise.resolve();
    }
    if (!tokens.length) return Promise.resolve(); // 令牌都没了：和没令牌时一样，记下、不推
    if (this.overHourly(userId, hostId, item.id)) return Promise.resolve();
    return this.deliver(userId, hostId, tokens, item, attempt);
  }

  /**
   * 电脑下线了（hub 确认这台电脑没有别的连接以后才调）：忘掉它最近的列表，取消它等着的重推。
   * 不然到点会照着下线前的列表推一条可能早就失效的通知。等着重推的记录已经撤掉（这里再撤一次，以防上回撤销失败），
   * 电脑重连后发来的列表里还有这条的话会重新推。
   * 列表没了不算审批处理掉：推过的通知不撤，记着推给了谁，重连后看电脑发来的列表再说；下线满 SHOWN_KEEP_MS 就忘掉（cleanup）。
   */
  hostGone(userId, hostId) {
    const key = hostKey(userId, hostId);
    this.lists.delete(key);
    this.armed.delete(key);
    this.goneAt.set(key, this.now());
    this.clearHold(userId, hostId);
    for (const [key, r] of this.retries) {
      if (r.userId !== userId || r.hostId !== hostId) continue;
      this.timers.clearTimeout(r.timer);
      this.retries.delete(key);
      this.unmark(userId, hostId, r.item.id);
    }
  }

  /**
   * 电脑连上了（hub 每次电脑鉴权成功时调，包括新连接顶掉还没断开的旧连接时，那时不会有 hostGone）。
   * 被控端刚启动时还没读到审批，会先发一份空列表，照着它撤就把还在等的通知全撤了：所以这次连上以后，
   * 收到过非空的列表（arm）之前，空列表不拿来撤回。代价是重连前推过的审批要是在断开期间全处理掉了，
   * 通知要等电脑下次发非空列表（来了新审批）时才撤。
   */
  hostOnline(userId, hostId) {
    const key = hostKey(userId, hostId);
    this.armed.delete(key);
    this.goneAt.delete(key);
  }

  cleanup() {
    if (this.closed) return;
    try {
      this.store.purgeNotified(this.now() - NOTIFIED_KEEP_MS);
    } catch (err) {
      this.log(`[push] 清理推送记录失败: ${err.message}`);
    }
    const now = this.now();
    for (const [key, last] of this.lists) if (last.at <= now - LIST_KEEP_MS) this.lists.delete(key);
    for (const [key, at] of this.goneAt) {
      if (at > now - SHOWN_KEEP_MS) continue;
      this.goneAt.delete(key);
      this.shown.delete(key);
    }
    for (const [uk, until] of this.cappedLogged) if (until <= now) this.cappedLogged.delete(uk);
    this.perHour.cleanup();
    this.revokeRate.cleanup();
    this.registerRate.cleanup();
    this.listRate.cleanup();
  }

  /**
   * 停止推送，等着的重推都取消（它们的推送记录已经撤掉，服务器下次启动后电脑发来列表时照样推）。
   * 推过谁只在内存里：重启以后，重启前推过的审批不会再撤回
   */
  close() {
    this.closed = true;
    this.shown.clear();
    this.armed.clear();
    this.goneAt.clear();
    for (const r of this.retries.values()) this.timers.clearTimeout(r.timer);
    this.retries.clear();
    for (const timer of this.holds.values()) this.timers.clearTimeout(timer);
    this.holds.clear();
  }
}

/**
 * 浏览器的标准推送（Web Push，发送在 web-push.js）。登记、去重、推迟、限额、重推都用上面那一套，不同的是：
 *   - 令牌是浏览器给的订阅（地址加两个加密用的公开值），整理成一行 JSON 存；
 *   - 一个请求只能发给一个订阅，所以一条审批要逐台发，有的成有的不成：只给没成的重推，已经响过的不再响；
 *   - 发出去的收不回来（苹果要求每次推送都显示通知，不能靠再推一条去撤），处理掉的审批由网页打开时自己清（web/push.js）；
 *   - 内容端到端加密，苹果、谷歌看不到，所以默认带细节（会话名、问题）。
 */
class WebPushService extends PushService {
  /** @param {object} opts 同 PushService，client 是 createWebPushClient 的结果，没开时为 null */
  constructor({ client, options = {}, ...rest }) {
    super({ ...rest, huawei: null, options });
    this.platform = 'web';
    // 一次登录就是一个浏览器，只有最新的订阅有用。有开发者报告苹果对作废的旧订阅照样回 201，光靠 404、410 清不干净
    this.onePerLogin = true;
    this.client = client || null;
    this.showDetail = options.showDetail !== false;
    /**
     * 有的设备推到了、有的没推到的审批：retryKey -> { left, parked, at }，left 是还要补的令牌。
     * 它们的推送记录一直留在数据库里（unmark 不撤），所以推到过的设备不会再响；这里的要是丢了（服务器重启、过期清理），
     * 只是没推到的那几台补不到这一条。parked 为 true 时没有正在发的：等着重推，或者电脑断线、出错停下了，
     * 后一种等它再出现在电脑的列表里时接着补（markFresh）。
     * @type {Map<string, { left: string[], parked: boolean, at: number }>}
     */
    this.partial = new Map();
    this.testRate = new WindowCounter(MAX_TESTS_PER_HOUR, 3600 * 1000, this.now);
    /** 推送服务说已经失效的订阅（tagOf）。浏览器有时还留着它、每次连上都拿来登记，要告诉网页换一个。只在内存里：重启后再推一次就又知道了 */
    this.dead = new Set();
    /** 等着再试的确认通知：定时器 -> 不等了 */
    this.testWaits = new Map();
  }

  get enabled() {
    return !!this.client;
  }

  parseToken(token) {
    return parseSubscription(token);
  }

  tagOf(token) {
    return subscriptionTag(token);
  }

  isDead(value) {
    return this.dead.has(this.tagOf(value));
  }

  /** 和华为那边的记录分开：同一条审批两边各推一次 */
  markId(approvalId) {
    return `web:${approvalId}`;
  }

  /** 有设备推到过的不撤记录，只记下停住了，之后只补给没推到的 */
  unmark(userId, hostId, approvalId) {
    const owed = this.partial.get(retryKey(userId, hostId, approvalId));
    if (!owed) return super.unmark(userId, hostId, approvalId);
    owed.parked = true;
    return true;
  }

  /** 除了没推过的，停住了、还没补完的也接着推（推给哪几台由 deliver 看 partial） */
  markFresh(userId, hostId, items) {
    const fresh = super.markFresh(userId, hostId, items);
    if (!fresh) return null;
    return items.filter((x) => {
      const key = retryKey(userId, hostId, x.id);
      const p = this.partial.get(key);
      return fresh.includes(x) || (p && p.parked && !this.retries.has(key));
    });
  }

  /** 只给没推到的那几台补推时不算每小时的条数：不然一台一直连不上的设备会把上限用完，推得到的手机也收不到新审批 */
  overHourly(userId, hostId, approvalId) {
    if (this.partial.has(retryKey(userId, hostId, approvalId))) return false;
    return super.overHourly(userId, hostId, approvalId);
  }

  cleanup() {
    super.cleanup();
    if (this.closed) return;
    for (const [key, p] of this.partial) if (p.at <= this.now() - SHOWN_KEEP_MS) this.partial.delete(key);
    this.testRate.cleanup();
  }

  deliver(userId, hostId, tokens, item, attempt) {
    const key = retryKey(userId, hostId, item.id);
    const owed = this.partial.get(key);
    if (owed) owed.parked = false;
    const targets = owed ? tokens.filter((t) => owed.left.includes(t)) : tokens;
    const payload = { approvalId: item.id, hostId, kind: item.kind, title: item.title, body: item.body };
    const job = Promise.all(targets.map((t) => this.sendOne(userId, t, payload, `审批 ${item.id}`)))
      .then((results) => {
        const failed = targets.filter((_, i) => results[i] === 'retry');
        this.partial.delete(key);
        if (!failed.length) return;
        if (owed || results.includes('ok')) {
          if (attempt >= RETRY_DELAYS_MS.length) {
            this.log(`[push] 审批 ${item.id} 还有 ${failed.length} 台设备没推到，不再重推`);
            return;
          }
          this.partial.set(key, { left: failed, parked: false, at: this.now() });
        }
        this.retryLater(userId, hostId, item, attempt);
      })
      .catch((err) => this.log(`[push] 处理审批 ${item.id} 的推送结果出错: ${err && err.message}`))
      .finally(() => this.inflight.delete(job));
    this.inflight.add(job);
    return job;
  }

  /**
   * 刚打开通知时发一条确认，让用户当场知道这条路通不通。失败只记日志，不重试；只有说订阅失效的，等一会儿再试一次。
   * 返回值同 sendOne，没发的为 undefined
   */
  sendTest(userId, token) {
    const value = this.enabled && !this.closed ? this.parseToken(token) : null;
    if (!value) return Promise.resolve();
    const uk = String(userId);
    if (this.testRate.hit(uk)) {
      if (this.testRate.count(uk) === MAX_TESTS_PER_HOUR + 1) this.log(`[push] 账号 ${userId} 一小时内要的确认通知超过 ${MAX_TESTS_PER_HOUR} 条，这一小时里余下的不发`);
      return Promise.resolve();
    }
    const payload = { approvalId: '', hostId: '', kind: 'test', title: '通知已打开', body: '以后有新的提问和审批，会这样提醒你' };
    const job = this.sendOne(userId, value, payload, '确认通知', true)
      .then(async (result) => {
        if (result !== 'maybe-gone' || this.closed) return result;
        await new Promise((done) => {
          const timer = this.timers.setTimeout(() => { this.testWaits.delete(timer); done(); }, FRESH_DEAD_RETRY_MS);
          this.testWaits.set(timer, done);
        });
        if (this.closed) return undefined;
        if (this.isDead(value)) return 'gone'; // 等的时候有审批推到它，已经按失效删了
        if (!this.store.pushTokens(userId, this.platform).includes(value)) return undefined; // 等的时候关掉了、换了一个
        return this.sendOne(userId, value, payload, '确认通知');
      })
      .finally(() => this.inflight.delete(job));
    this.inflight.add(job);
    return job;
  }

  /**
   * 给一个订阅发一条。不抛异常。doubt 为真时，说订阅失效的先不当真、不删，返回 maybe-gone
   * @returns {Promise<'ok'|'retry'|'gone'|'failed'|'maybe-gone'>} retry 是暂时性失败，值得过一阵再推；gone 是这个订阅已经失效
   */
  async sendOne(userId, token, payload, what, doubt = false) {
    try {
      const r = await this.client.send(token, payload, { ttl: this.ttl, topic: payload.approvalId });
      if (r.ok) return 'ok';
      this.log(`[push] ${what} 没推到 ${this.tagOf(token)}: HTTP ${r.status} ${redact(r.msg, [])}`);
      if (r.dead) {
        if (doubt) return 'maybe-gone';
        this.dropDead(userId, token);
        return 'gone';
      }
      return r.transient ? 'retry' : 'failed';
    } catch (err) {
      // 网络错误、超时。fetch 的 message 只有 fetch failed，原因在 cause 里
      const why = err && err.name === 'TimeoutError' ? '超时' : (err && err.cause && err.cause.code) || (err && err.message);
      this.log(`[push] ${what} 推送到 ${this.tagOf(token)} 出错: ${why}`);
      return 'retry';
    }
  }

  /** 推送服务说这个订阅失效了：记住它、从数据库删掉。删的时候出错不要紧，下次推到它还会再来一遍 */
  dropDead(userId, token) {
    if (this.closed) return;
    this.dead.add(this.tagOf(token));
    if (this.dead.size > MAX_DEAD_REMEMBERED) this.dead.delete(this.dead.values().next().value);
    try {
      this.store.deletePushTokens([token], userId, this.now());
      this.log(`[push] 这个订阅已经失效，删除: ${this.tagOf(token)}`);
      this.onTokensChanged(userId);
    } catch (err) {
      this.log(`[push] 删除失效的订阅 ${this.tagOf(token)} 失败: ${err.message}`);
    }
  }

  close() {
    super.close();
    this.partial.clear();
    for (const [timer, done] of this.testWaits) {
      this.timers.clearTimeout(timer);
      done();
    }
    this.testWaits.clear();
  }
}

/** 把几种推送合成一个交给 hub：登记按平台分给对应的那种，电脑的审批列表、上线下线每种都告诉 */
class PushGroup {
  /** @param {PushService[]} services */
  constructor(services) {
    this.services = services.filter((s) => s.enabled);
  }

  get enabled() {
    return this.services.length > 0;
  }

  register(userId, authTokenId, platform, token) {
    if (!PLATFORMS.has(platform)) return { ok: false, error: 'bad-platform' };
    const s = this.services.find((x) => x.platform === platform);
    return s ? s.register(userId, authTokenId, platform, token) : { ok: false, error: 'push-not-configured' };
  }

  unregister(userId, token) {
    return this.services.some((s) => s.unregister(userId, token));
  }

  /** 刚登记的设备要一条确认通知；只有网页推送有 */
  sendTest(userId, platform, token) {
    const s = this.services.find((x) => x.platform === platform);
    return s && s.sendTest ? s.sendTest(userId, token).catch(() => 'failed') : Promise.resolve('failed');
  }

  hasTokens(userId) {
    return this.services.some((s) => s.hasTokens(userId));
  }

  onApprovals(userId, hostId, list) {
    return Promise.all(this.services.map((s) => s.onApprovals(userId, hostId, list))).then(() => {});
  }

  hostOnline(userId, hostId) {
    for (const s of this.services) s.hostOnline(userId, hostId);
  }

  hostGone(userId, hostId) {
    for (const s of this.services) s.hostGone(userId, hostId);
  }
}

module.exports = {
  PushService,
  WebPushService,
  PushGroup,
  huaweiNotification,
  approvalText,
  notifyIdOf,
  MAX_TOKENS_PER_USER,
  MAX_NOTIFIED_PER_USER,
  MAX_LISTS_PER_MIN,
  RETRY_DELAYS_MS,
  DEFAULT_ALERT_DELAY_SEC,
};
