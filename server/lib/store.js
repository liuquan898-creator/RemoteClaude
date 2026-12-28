'use strict';
/**
 * 账号数据：用户、登录令牌、邮箱验证码。用 Node 自带的 SQLite（node:sqlite），不需要编译原生模块。
 * 时间一律是毫秒时间戳。令牌和验证码只存散列值。
 * 表结构的升级靠 CREATE ... IF NOT EXISTS：新加的表在已有数据库上第一次启动时自动建好，不改旧表。
 */
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tokens (
  id           INTEGER PRIMARY KEY,
  token_hash   TEXT NOT NULL UNIQUE,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind         TEXT NOT NULL CHECK (kind IN ('viewer', 'host')),
  device_id    TEXT NOT NULL,
  device_name  TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS tokens_by_user ON tokens(user_id, kind);

CREATE TABLE IF NOT EXISTS email_codes (
  email      TEXT NOT NULL,
  purpose    TEXT NOT NULL,
  code_hash  TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (email, purpose)
);

-- 手机的厂商推送令牌（docs/09 第 10 节）。一个推送令牌只属于一个账号（谁最后登记归谁），
-- 并挂在登记它的那个控制端登录令牌上：退出登录、重置密码、令牌过期时随之删除，不会再往这台手机推。
CREATE TABLE IF NOT EXISTS push_tokens (
  token         TEXT PRIMARY KEY,
  platform      TEXT NOT NULL,
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  auth_token_id INTEGER NOT NULL REFERENCES tokens(id) ON DELETE CASCADE,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS push_tokens_by_user ON push_tokens(user_id, platform);
CREATE INDEX IF NOT EXISTS push_tokens_by_auth ON push_tokens(auth_token_id);

-- 已经推送过的审批，免得电脑重连、重发列表、服务器重启后再推一遍。网页推送的编号前面带 web:，和华为推送分开记。审批编号随机不重复，
-- 审批最长等 7 天，所以记录留 8 天后清掉，不随审批从列表里消失而删。每个账号最多留的条数见 push.js。
CREATE TABLE IF NOT EXISTS push_notified (
  user_id     INTEGER NOT NULL,
  host_id     TEXT NOT NULL,
  approval_id TEXT NOT NULL,
  at          INTEGER NOT NULL,
  PRIMARY KEY (user_id, host_id, approval_id)
);
CREATE INDEX IF NOT EXISTS push_notified_by_at ON push_notified(at);

-- 服务器自己生成、要一直留着的密钥。现在只有 vapid：网页推送的签名密钥（docs/09 第 13 节）。
-- 丢了的话浏览器原来的订阅全都作废，要等用户再打开一次网页才重新订阅，所以和订阅放在同一个库里、一起备份
CREATE TABLE IF NOT EXISTS server_keys (
  name       TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- 从手机解锁电脑时记下的 Windows 密码（docs/06"记住解锁密码"）。电脑用只有它自己解得开的钥匙（Windows DPAPI）加密，
-- 这里只有密文，服务器解不开；只有那台电脑自己的连接能读写。每台电脑一条，电脑退出登录、账号重置密码时删掉。
CREATE TABLE IF NOT EXISTS unlock_secrets (
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  host_id    TEXT NOT NULL,
  blob       TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, host_id)
);

-- 开机器（docs/14）：家里一直开着的小设备（ESP32 等），只收开机指令、在局域网里发网络唤醒包。
-- 不放进 tokens 表：那张表的 kind 有 CHECK 约束，老数据库上改不了；分开放也让开机器的令牌碰不到别的东西。
-- 同一账号、同一 device_id 只留一个令牌，重新配对时旧的作废
CREATE TABLE IF NOT EXISTS wakers (
  id           INTEGER PRIMARY KEY,
  token_hash   TEXT NOT NULL UNIQUE,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id    TEXT NOT NULL,
  device_name  TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS wakers_by_user ON wakers(user_id, device_id);

-- 开机器的配对码：手机上点"添加开机器"时发，10 分钟有效，用一次就删；每个账号同时只有一个
CREATE TABLE IF NOT EXISTS waker_codes (
  code_hash  TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);

-- 电脑报上来的网卡地址（JSON 数组），开机时交给开机器。电脑退出登录时删掉
CREATE TABLE IF NOT EXISTS host_macs (
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  host_id    TEXT NOT NULL,
  macs       TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, host_id)
);

-- 用户给电脑起的备注名（协议文档 2.13），没起过的没有记录。电脑退出登录、账号重置密码都不删：再登录上来还是原来的备注名
CREATE TABLE IF NOT EXISTS host_remarks (
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  host_id    TEXT NOT NULL,
  name       TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, host_id)
);
`;

class Store {
  /** @param {string} file 数据库文件路径，或 ':memory:' */
  constructor(file) {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;');
    if (file !== ':memory:') this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec(SCHEMA);

    const p = (sql) => this.db.prepare(sql);
    this.q = {
      userByEmail: p('SELECT id, email, password_hash FROM users WHERE email = ?'),
      countUsers: p('SELECT COUNT(*) AS n FROM users'),
      insertUser: p('INSERT INTO users (email, password_hash, created_at) VALUES (?, ?, ?)'),
      setPassword: p('UPDATE users SET password_hash = ? WHERE id = ?'),

      putCode: p(`INSERT INTO email_codes (email, purpose, code_hash, expires_at, attempts) VALUES (?, ?, ?, ?, 0)
                  ON CONFLICT (email, purpose) DO UPDATE SET code_hash = excluded.code_hash,
                  expires_at = excluded.expires_at, attempts = 0`),
      getCode: p('SELECT code_hash, expires_at, attempts FROM email_codes WHERE email = ? AND purpose = ?'),
      bumpCode: p('UPDATE email_codes SET attempts = attempts + 1 WHERE email = ? AND purpose = ?'),
      deleteCode: p('DELETE FROM email_codes WHERE email = ? AND purpose = ?'),

      insertToken: p(`INSERT INTO tokens (token_hash, user_id, kind, device_id, device_name, created_at, last_used_at, expires_at)
                      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
      tokensForDevice: p('SELECT id FROM tokens WHERE user_id = ? AND kind = ? AND device_id = ?'),
      deleteTokensForDevice: p('DELETE FROM tokens WHERE user_id = ? AND kind = ? AND device_id = ?'),
      tokenByHash: p(`SELECT t.id, t.user_id, t.kind, t.device_id, t.device_name, t.expires_at, u.email
                      FROM tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = ?`),
      touchToken: p('UPDATE tokens SET last_used_at = ?, expires_at = ? WHERE id = ?'),
      deleteTokenById: p('DELETE FROM tokens WHERE id = ?'),
      tokensOfUser: p('SELECT id FROM tokens WHERE user_id = ?'),
      deleteTokensOfUser: p('DELETE FROM tokens WHERE user_id = ?'),
      hostDevices: p(`SELECT t.device_id, t.device_name, r.name AS remark FROM tokens t
                      LEFT JOIN host_remarks r ON r.user_id = t.user_id AND r.host_id = t.device_id
                      WHERE t.user_id = ? AND t.kind = 'host' AND t.expires_at > ? ORDER BY t.last_used_at DESC`),
      putHostRemark: p(`INSERT INTO host_remarks (user_id, host_id, name, updated_at) VALUES (?, ?, ?, ?)
                        ON CONFLICT (user_id, host_id) DO UPDATE SET name = excluded.name, updated_at = excluded.updated_at`),
      deleteHostRemark: p('DELETE FROM host_remarks WHERE user_id = ? AND host_id = ?'),

      pushTokenOwner: p('SELECT user_id FROM push_tokens WHERE token = ?'),
      upsertPushToken: p(`INSERT INTO push_tokens (token, platform, user_id, auth_token_id, created_at, updated_at)
                          VALUES (?, ?, ?, ?, ?, ?)
                          ON CONFLICT (token) DO UPDATE SET platform = excluded.platform, user_id = excluded.user_id,
                          auth_token_id = excluded.auth_token_id, updated_at = excluded.updated_at`),
      trimPushTokens: p(`DELETE FROM push_tokens WHERE user_id = ? AND platform = ? AND token NOT IN
                         (SELECT token FROM push_tokens WHERE user_id = ? AND platform = ? ORDER BY updated_at DESC, rowid DESC LIMIT ?)`),
      deletePushTokenOfUser: p('DELETE FROM push_tokens WHERE token = ? AND user_id = ? AND platform = ?'),
      deleteOtherPushTokens: p('DELETE FROM push_tokens WHERE auth_token_id = ? AND platform = ? AND token <> ?'),
      deletePushTokenIfOwner: p('DELETE FROM push_tokens WHERE token = ? AND user_id = ? AND updated_at <= ?'),
      pushTokensOfUser: p('SELECT token FROM push_tokens WHERE user_id = ? AND platform = ? ORDER BY updated_at DESC'),

      getServerKey: p('SELECT value FROM server_keys WHERE name = ?'),
      putServerKey: p('INSERT INTO server_keys (name, value, created_at) VALUES (?, ?, ?)'),

      getUnlockSecret: p('SELECT blob FROM unlock_secrets WHERE user_id = ? AND host_id = ?'),
      putUnlockSecret: p(`INSERT INTO unlock_secrets (user_id, host_id, blob, updated_at) VALUES (?, ?, ?, ?)
                          ON CONFLICT (user_id, host_id) DO UPDATE SET blob = excluded.blob, updated_at = excluded.updated_at`),
      deleteUnlockSecret: p('DELETE FROM unlock_secrets WHERE user_id = ? AND host_id = ?'),
      deleteUnlockSecretsOfUser: p('DELETE FROM unlock_secrets WHERE user_id = ?'),
      markNotified: p('INSERT OR IGNORE INTO push_notified (user_id, host_id, approval_id, at) VALUES (?, ?, ?, ?)'),
      countNotified: p('SELECT COUNT(*) AS n FROM push_notified WHERE user_id = ?'),
      trimNotified: p(`DELETE FROM push_notified WHERE rowid IN
                       (SELECT rowid FROM push_notified WHERE user_id = ? ORDER BY at, rowid LIMIT ?)`),
      unmarkNotified: p('DELETE FROM push_notified WHERE user_id = ? AND host_id = ? AND approval_id = ?'),
      purgeNotified: p('DELETE FROM push_notified WHERE at <= ?'),

      deleteWakerCodesOfUser: p('DELETE FROM waker_codes WHERE user_id = ?'),
      insertWakerCode: p('INSERT INTO waker_codes (code_hash, user_id, expires_at) VALUES (?, ?, ?)'),
      wakerCodeByHash: p('SELECT user_id, expires_at FROM waker_codes WHERE code_hash = ?'),
      deleteWakerCode: p('DELETE FROM waker_codes WHERE code_hash = ?'),
      wakersForDevice: p('SELECT id FROM wakers WHERE user_id = ? AND device_id = ?'),
      deleteWakersForDevice: p('DELETE FROM wakers WHERE user_id = ? AND device_id = ?'),
      insertWaker: p(`INSERT INTO wakers (token_hash, user_id, device_id, device_name, created_at, last_used_at, expires_at)
                      VALUES (?, ?, ?, ?, ?, ?, ?)`),
      wakerByHash: p(`SELECT w.id, w.user_id, w.device_id, w.device_name, w.expires_at, u.email
                      FROM wakers w JOIN users u ON u.id = w.user_id WHERE w.token_hash = ?`),
      touchWaker: p('UPDATE wakers SET last_used_at = ?, expires_at = ? WHERE id = ?'),
      wakersOfUser: p(`SELECT id, device_id, device_name, last_used_at FROM wakers
                       WHERE user_id = ? AND expires_at > ? ORDER BY created_at`),
      wakerIdsOfUser: p('SELECT id FROM wakers WHERE user_id = ?'),
      deleteWakersOfUser: p('DELETE FROM wakers WHERE user_id = ?'),
      getHostMacs: p('SELECT macs FROM host_macs WHERE user_id = ? AND host_id = ?'),
      hostMacsOfUser: p('SELECT host_id, macs FROM host_macs WHERE user_id = ?'),
      putHostMacs: p(`INSERT INTO host_macs (user_id, host_id, macs, updated_at) VALUES (?, ?, ?, ?)
                      ON CONFLICT (user_id, host_id) DO UPDATE SET macs = excluded.macs, updated_at = excluded.updated_at`),
      deleteHostMacs: p('DELETE FROM host_macs WHERE user_id = ? AND host_id = ?'),

      purgeTokens: p('DELETE FROM tokens WHERE expires_at <= ?'),
      purgeWakers: p('DELETE FROM wakers WHERE expires_at <= ?'),
      purgeWakerCodes: p('DELETE FROM waker_codes WHERE expires_at <= ?'),
      // 电脑的登录令牌都没了：它报过的网卡地址也删掉（同上面的解锁密码）
      purgeOrphanMacs: p(`DELETE FROM host_macs WHERE NOT EXISTS (SELECT 1 FROM tokens t
                          WHERE t.user_id = host_macs.user_id AND t.kind = 'host' AND t.device_id = host_macs.host_id)`),
      // 电脑的登录令牌都没了（过期、被顶掉以后又没再登录）：它记下的解锁密码也删掉
      purgeOrphanSecrets: p(`DELETE FROM unlock_secrets WHERE NOT EXISTS (SELECT 1 FROM tokens t
                             WHERE t.user_id = unlock_secrets.user_id AND t.kind = 'host' AND t.device_id = unlock_secrets.host_id)`),
      purgeCodes: p('DELETE FROM email_codes WHERE expires_at <= ?'),
    };
  }

  findUserByEmail(email) {
    return this.q.userByEmail.get(email) || null;
  }

  /** 一共有多少个账号 */
  countUsers() {
    return Number(this.q.countUsers.get().n);
  }

  /** 新建用户，返回 id；邮箱已存在时返回 null */
  createUser(email, passwordHash, now) {
    try {
      return Number(this.q.insertUser.run(email, passwordHash, now).lastInsertRowid);
    } catch (err) {
      if (err && err.errcode === 2067) return null; // SQLITE_CONSTRAINT_UNIQUE
      throw err;
    }
  }

  setPassword(userId, passwordHash) {
    this.q.setPassword.run(passwordHash, userId);
  }

  putCode(email, purpose, codeHash, expiresAt) {
    this.q.putCode.run(email, purpose, codeHash, expiresAt);
  }

  getCode(email, purpose) {
    return this.q.getCode.get(email, purpose) || null;
  }

  bumpCodeAttempts(email, purpose) {
    this.q.bumpCode.run(email, purpose);
  }

  deleteCode(email, purpose) {
    this.q.deleteCode.run(email, purpose);
  }

  /**
   * 给一台设备发新令牌：同一账号、同一角色、同一设备的旧令牌一并作废。
   * @returns {{ id: number, revokedIds: number[] }}
   */
  issueToken({ tokenHash, userId, kind, deviceId, deviceName, now, expiresAt }) {
    this.db.exec('BEGIN');
    try {
      const revokedIds = this.q.tokensForDevice.all(userId, kind, deviceId).map((r) => Number(r.id));
      this.q.deleteTokensForDevice.run(userId, kind, deviceId);
      const id = Number(this.q.insertToken.run(tokenHash, userId, kind, deviceId, deviceName, now, now, expiresAt).lastInsertRowid);
      this.db.exec('COMMIT');
      return { id, revokedIds };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  findToken(tokenHash) {
    return this.q.tokenByHash.get(tokenHash) || null;
  }

  touchToken(id, now, expiresAt) {
    this.q.touchToken.run(now, expiresAt, id);
  }

  deleteToken(id) {
    this.q.deleteTokenById.run(id);
  }

  /** 删除一个用户的全部令牌，返回被删的令牌 id */
  deleteTokensOfUser(userId) {
    const ids = this.q.tokensOfUser.all(userId).map((r) => Number(r.id));
    this.q.deleteTokensOfUser.run(userId);
    return ids;
  }

  /** 服务器自己的密钥：没有就用 create() 生成一份存下 */
  serverKey(name, create, now) {
    const row = this.q.getServerKey.get(name);
    if (row) return String(row.value);
    const value = create();
    this.q.putServerKey.run(name, value, now);
    return value;
  }

  /** 这台电脑记下的解锁密码的密文，没有时为 null */
  getUnlockSecret(userId, hostId) {
    const row = this.q.getUnlockSecret.get(userId, hostId);
    return row ? String(row.blob) : null;
  }

  putUnlockSecret(userId, hostId, blob, now) {
    this.q.putUnlockSecret.run(userId, hostId, blob, now);
  }

  deleteUnlockSecret(userId, hostId) {
    this.q.deleteUnlockSecret.run(userId, hostId);
  }

  deleteUnlockSecretsOfUser(userId) {
    this.q.deleteUnlockSecretsOfUser.run(userId);
  }

  /** 账号下登录着的电脑（未过期的被控端令牌）。name 是电脑自己报的名字，remark 是用户起的备注名，没起过时为 null */
  hostDevices(userId, now) {
    return this.q.hostDevices.all(userId, now).map((r) => ({ id: r.device_id, name: r.device_name, remark: r.remark }));
  }

  putHostRemark(userId, hostId, name, now) {
    this.q.putHostRemark.run(userId, hostId, name, now);
  }

  deleteHostRemark(userId, hostId) {
    this.q.deleteHostRemark.run(userId, hostId);
  }

  /**
   * 登记（或转移）一个推送令牌，账号下每种平台最多留 maxPerUser 个，多出的删最久没登记过的。
   * onePerLogin 为 true 时先删掉这次登录在这个平台上的其它令牌（先删再数，免得挤掉别的设备）。
   * @returns {{ previousUserId: number|null }} 令牌原来属于哪个账号（新令牌为 null）
   */
  putPushToken({ token, platform, userId, authTokenId, now, maxPerUser, onePerLogin = false }) {
    this.db.exec('BEGIN');
    try {
      const prev = this.q.pushTokenOwner.get(token);
      if (onePerLogin) this.q.deleteOtherPushTokens.run(authTokenId, platform, token);
      this.q.upsertPushToken.run(token, platform, userId, authTokenId, now, now);
      this.q.trimPushTokens.run(userId, platform, userId, platform, maxPerUser);
      this.db.exec('COMMIT');
      return { previousUserId: prev ? Number(prev.user_id) : null };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /** 删掉本账号在这个平台上的一个推送令牌；不是本账号的不动。返回是否删了 */
  deletePushTokenOfUser(token, userId, platform) {
    return Number(this.q.deletePushTokenOfUser.run(token, userId, platform).changes) > 0;
  }

  /**
   * 删推送服务说无效的令牌。只删发送时还属于这个账号、之后没重新登记过的
   * （发送要一会儿，这期间手机可能换了账号重新登记，那是新的登记，不该删）。
   */
  deletePushTokens(tokens, userId, sentAt) {
    let n = 0;
    for (const t of tokens) n += Number(this.q.deletePushTokenIfOwner.run(t, userId, sentAt).changes);
    return n;
  }

  pushTokens(userId, platform) {
    return this.q.pushTokensOfUser.all(userId, platform).map((r) => r.token);
  }

  /**
   * 记下这一批审批推送过了，返回第一次记下的编号。整批一个事务：一份列表最多 100 条，逐条提交太慢，
   * 中途出错也不会只记了一半。账号的记录超过 maxPerUser 条时删最旧的，表的大小有上限。
   * @returns {string[]}
   */
  markNotifiedBatch(userId, hostId, approvalIds, now, maxPerUser) {
    this.db.exec('BEGIN');
    try {
      const fresh = approvalIds.filter((id) => Number(this.q.markNotified.run(userId, hostId, id, now).changes) > 0);
      if (fresh.length) {
        const over = Number(this.q.countNotified.get(userId).n) - maxPerUser;
        if (over > 0) this.q.trimNotified.run(userId, over);
      }
      this.db.exec('COMMIT');
      return fresh;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /** 推送没发出去（网络、对方服务器出错、超过每小时上限）：撤掉记录，之后重推或等电脑下次发列表 */
  unmarkNotified(userId, hostId, approvalId) {
    this.q.unmarkNotified.run(userId, hostId, approvalId);
  }

  purgeNotified(before) {
    this.q.purgeNotified.run(before);
  }

  // ---------------------------------------------------------------- 开机器（docs/14）

  /** 记下一个配对码（只存散列），账号原来的配对码作废 */
  putWakerCode(userId, codeHash, expiresAt) {
    this.db.exec('BEGIN');
    try {
      this.q.deleteWakerCodesOfUser.run(userId);
      this.q.insertWakerCode.run(codeHash, userId, expiresAt);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /** 用掉一个配对码：有效时删掉它、返回账号 id；不存在或过期时返回 null（过期的也删掉） */
  takeWakerCode(codeHash, now) {
    const row = this.q.wakerCodeByHash.get(codeHash);
    if (!row) return null;
    this.q.deleteWakerCode.run(codeHash);
    return Number(row.expires_at) > now ? Number(row.user_id) : null;
  }

  /**
   * 给一台开机器发令牌：同一账号、同一 device_id 的旧令牌一并作废。
   * @returns {{ id: number, revokedIds: number[] }}
   */
  issueWaker({ tokenHash, userId, deviceId, deviceName, now, expiresAt }) {
    this.db.exec('BEGIN');
    try {
      const revokedIds = this.q.wakersForDevice.all(userId, deviceId).map((r) => Number(r.id));
      this.q.deleteWakersForDevice.run(userId, deviceId);
      const id = Number(this.q.insertWaker.run(tokenHash, userId, deviceId, deviceName, now, now, expiresAt).lastInsertRowid);
      this.db.exec('COMMIT');
      return { id, revokedIds };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  findWaker(tokenHash) {
    return this.q.wakerByHash.get(tokenHash) || null;
  }

  touchWaker(id, now, expiresAt) {
    this.q.touchWaker.run(now, expiresAt, id);
  }

  /** 账号下配对过的开机器（未过期的） */
  wakers(userId, now) {
    return this.q.wakersOfUser.all(userId, now).map((r) => ({
      rowId: Number(r.id),
      id: String(r.device_id),
      name: String(r.device_name),
      lastUsedAt: Number(r.last_used_at),
    }));
  }

  /** 删掉账号下的一台开机器，返回被删的令牌 id（没有这台时为空） */
  deleteWaker(userId, deviceId) {
    const ids = this.q.wakersForDevice.all(userId, deviceId).map((r) => Number(r.id));
    this.q.deleteWakersForDevice.run(userId, deviceId);
    return ids;
  }

  /** 删掉账号下全部开机器（重置密码时），返回被删的令牌 id */
  deleteWakersOfUser(userId) {
    const ids = this.q.wakerIdsOfUser.all(userId).map((r) => Number(r.id));
    this.q.deleteWakersOfUser.run(userId);
    this.q.deleteWakerCodesOfUser.run(userId);
    return ids;
  }

  /** 电脑报过的网卡地址，没有时为 null */
  getHostMacs(userId, hostId) {
    const row = this.q.getHostMacs.get(userId, hostId);
    if (!row) return null;
    try {
      const list = JSON.parse(String(row.macs));
      return Array.isArray(list) ? list : null;
    } catch {
      return null;
    }
  }

  /** 账号下报过网卡地址的电脑的 id */
  hostsWithMacs(userId) {
    return new Set(this.q.hostMacsOfUser.all(userId).map((r) => String(r.host_id)));
  }

  putHostMacs(userId, hostId, macs, now) {
    this.q.putHostMacs.run(userId, hostId, JSON.stringify(macs), now);
  }

  deleteHostMacs(userId, hostId) {
    this.q.deleteHostMacs.run(userId, hostId);
  }

  purgeExpired(now) {
    this.q.purgeTokens.run(now);
    this.q.purgeCodes.run(now);
    this.q.purgeOrphanSecrets.run();
    this.q.purgeWakers.run(now);
    this.q.purgeWakerCodes.run(now);
    this.q.purgeOrphanMacs.run();
  }

  close() {
    this.db.close();
  }
}

module.exports = { Store };
