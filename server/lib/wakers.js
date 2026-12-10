'use strict';
/**
 * 开机器（docs/14）：家里一直开着的小设备（ESP32 等），配对后连着信令服务器，只收开机指令，
 * 在局域网里发网络唤醒包（Wake-on-LAN）。电脑关着时它的被控端不在线，开机只能靠同一个局域网里的另一台设备。
 *
 * 这里管配对码、开机器的令牌、电脑报来的网卡地址的格式；连接和转发在 hub.js。消息约定见 docs/03-protocol.md 2.12。
 *
 * 开机器的令牌和电脑、手机的分开放（store.js 的 wakers 表），信令连接上也只认开机的几条消息：
 * 开机器丢了、被拆开读出令牌，拿它最多知道电脑的网卡地址、让电脑开机，看不到画面、操作不了电脑。
 */
const crypto = require('crypto');

const CODE_TTL_MS = 10 * 60 * 1000;
const TOKEN_TTL_MS = 180 * 86400 * 1000;
/** 配对码的字母表：去掉容易看错的 0 O 1 I L，31 个字符，8 位约 8.5×10^11 种 */
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LEN = 8;
const DEVICE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAC_RE = /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/;
/** 一台电脑最多记几个网卡地址 */
const MAX_MACS = 8;

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const codeHash = (code) => sha256(`waker:${code}`);

/** 新配对码，显示成 ABCD-EFGH */
function newCode() {
  let s = '';
  for (let i = 0; i < CODE_LEN; i++) s += CODE_ALPHABET[crypto.randomInt(0, CODE_ALPHABET.length)];
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

/** 开机器上填的配对码：去掉空白和横线、转大写；格式不对时返回空串 */
function normalizeCode(v) {
  const s = typeof v === 'string' ? v.toUpperCase().replace(/[\s-]/g, '') : '';
  return s.length === CODE_LEN && [...s].every((c) => CODE_ALPHABET.includes(c)) ? s : '';
}

/**
 * 电脑报来的网卡地址：转小写、横线换成冒号、去重，去掉全 0 和组播（含广播）地址，最多留 8 个，顺序不变。
 * 不是数组或者一个都不剩时返回 null
 */
function normalizeMacs(v) {
  if (!Array.isArray(v)) return null;
  const out = [];
  for (const x of v.slice(0, 32)) {
    if (typeof x !== 'string') continue;
    const m = x.trim().toLowerCase().replace(/-/g, ':');
    if (!MAC_RE.test(m) || m === '00:00:00:00:00:00') continue;
    if (parseInt(m.slice(0, 2), 16) & 1) continue;
    if (!out.includes(m)) out.push(m);
    if (out.length >= MAX_MACS) break;
  }
  return out.length ? out : null;
}

function deviceName(v) {
  const s = typeof v === 'string' ? v.trim().replace(/[\u0000-\u001f]/g, '') : '';
  return (s || '开机器').slice(0, 32);
}

class WakerService {
  /**
   * @param {object} opts
   * @param {import('./store').Store} opts.store
   */
  constructor({ store, log, now = Date.now }) {
    this.store = store;
    this.log = log || (() => {});
    this.now = now;
  }

  /** 给账号发一个新的配对码（原来的作废） */
  createCode(userId) {
    const code = newCode();
    this.store.putWakerCode(userId, codeHash(code.replace('-', '')), this.now() + CODE_TTL_MS);
    return { code, expiresIn: CODE_TTL_MS / 1000 };
  }

  /**
   * 开机器用配对码换令牌。码只能用一次。
   * @returns {{ ok: true, token: string, rowId: number, userId: number, email: string, wakerId: string, name: string, revokedIds: number[] }
   *         | { ok: false, reason: 'bad-request' | 'bad-code' }}
   */
  pair(code, deviceId, name) {
    if (typeof deviceId !== 'string' || !DEVICE_ID_RE.test(deviceId)) return { ok: false, reason: 'bad-request' };
    const c = normalizeCode(code);
    const userId = c ? this.store.takeWakerCode(codeHash(c), this.now()) : null;
    if (userId === null) return { ok: false, reason: 'bad-code' };
    const token = crypto.randomBytes(32).toString('base64url');
    const now = this.now();
    const wakerName = deviceName(name);
    const { id, revokedIds } = this.store.issueWaker({
      tokenHash: sha256(token),
      userId,
      deviceId,
      deviceName: wakerName,
      now,
      expiresAt: now + TOKEN_TTL_MS,
    });
    const row = this.store.findWaker(sha256(token));
    return { ok: true, token, rowId: id, userId, email: row ? row.email : '', wakerId: deviceId, name: wakerName, revokedIds };
  }

  /**
   * 校验开机器连信令用的令牌，成功时有效期从现在起顺延。
   * @returns {{ rowId: number, userId: number, email: string, wakerId: string, name: string } | null}
   */
  verify(token) {
    if (typeof token !== 'string' || !token) return null;
    const row = this.store.findWaker(sha256(token));
    const now = this.now();
    if (!row || row.expires_at <= now) return null;
    this.store.touchWaker(Number(row.id), now, now + TOKEN_TTL_MS);
    return { rowId: Number(row.id), userId: Number(row.user_id), email: row.email, wakerId: String(row.device_id), name: String(row.device_name) };
  }

  /** 账号下配对过的开机器 [{ id, name, lastUsedAt }] */
  list(userId) {
    return this.store.wakers(userId, this.now()).map(({ id, name, lastUsedAt }) => ({ id, name, lastUsedAt }));
  }

  /** 移除一台开机器，返回被作废的令牌 id */
  remove(userId, wakerId) {
    if (typeof wakerId !== 'string' || !wakerId) return [];
    return this.store.deleteWaker(userId, wakerId);
  }
}

module.exports = { WakerService, normalizeMacs, normalizeCode, CODE_TTL_MS };
