'use strict';
/**
 * 浏览器的标准推送（Web Push）：给打开了通知的网页控制端发系统通知，网页关着也能收到（docs/09 第 13 节）。
 * 主要给 iPhone 用：iOS 16.4 起，添加到主屏幕的网页能收。电脑、安卓上的浏览器走的是同一套标准。
 *
 * 浏览器订阅时给出一个地址（endpoint，苹果是 web.push.apple.com）和两个公开值（p256dh、auth），
 * 服务器把通知内容加密后 POST 到这个地址，由苹果、谷歌等转给那台设备。只有那个浏览器解得开内容。
 *
 *   请求和回复   RFC 8030
 *   内容加密     RFC 8291（密钥怎么算）、RFC 8188（aes128gcm 的格式）
 *   服务器签名   RFC 8292（VAPID）：ES256 的 JWT，浏览器订阅时记住公钥，只收这个服务器发的
 *
 * 只用 Node 自带的 crypto，不加依赖。日志里只出现地址的域名和一小段散列（subscriptionTag），不出现整个地址和密钥。
 */
const crypto = require('crypto');

/**
 * 只往这些推送服务发：地址是控制端发来的，不限制的话登录用户就能让服务器去请求任意网址（包括服务器内网）。
 * 依次是苹果、谷歌（Chrome、安卓的多数浏览器；后一个是 Chrome 测试版用的）、Mozilla（Firefox）、微软（Edge）
 */
const PUSH_HOSTS = [/^([a-z0-9-]+\.)*push\.apple\.com$/, /^fcm\.googleapis\.com$/, /^jmt17\.google\.com$/, /^([a-z0-9-]+\.)*push\.services\.mozilla\.com$/, /^([a-z0-9-]+\.)*notify\.windows\.com$/];
const MAX_SUBSCRIPTION_LEN = 2048;
/** 域名要写进日志、拿来存签名，太长的不收 */
const MAX_HOST_LEN = 100;
/** 签名的有效期，标准规定最多 24 小时；过了一半才重签（苹果要求每小时最多换一次） */
const JWT_TTL_SEC = 12 * 3600;
/** 最多存着给多少个推送服务地址签的名（苹果、Mozilla、微软的子域名不限），多了丢最早的 */
const MAX_SIGNED = 256;
const RECORD_SIZE = 4096;

const b64url = (v) => Buffer.from(v).toString('base64url');

/** 生成这台服务器的签名密钥。换掉它的话，原来的订阅全都作废 */
function generateVapidKeys() {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const priv = Buffer.alloc(32);
  const raw = ecdh.getPrivateKey(); // 开头是 0 时会短
  raw.copy(priv, 32 - raw.length);
  return { publicKey: b64url(ecdh.getPublicKey()), privateKey: b64url(priv) };
}

/** 定长的 base64url 值，不对返回 null */
function fixedBytes(v, length) {
  if (typeof v !== 'string' || !/^[A-Za-z0-9_-]+={0,2}$/.test(v)) return null;
  const buf = Buffer.from(v, 'base64url');
  return buf.length === length ? buf : null;
}

/**
 * 检查控制端发来的订阅（JSON.stringify(PushSubscription)），整理成固定写法的一行 JSON，存数据库、当推送令牌用。
 * 整理过的再交进来，结果不变。格式不对、地址不是认识的推送服务时返回 null。
 */
function parseSubscription(text) {
  if (typeof text !== 'string' || !text || text.length > MAX_SUBSCRIPTION_LEN) return null;
  let sub;
  let url;
  try {
    sub = JSON.parse(text);
    url = new URL(sub.endpoint);
  } catch {
    return null;
  }
  if (typeof sub.endpoint !== 'string' || url.protocol !== 'https:' || url.port || url.username || url.password || url.hash) return null;
  if (url.hostname.length > MAX_HOST_LEN || !PUSH_HOSTS.some((re) => re.test(url.hostname))) return null;
  const keys = sub.keys && typeof sub.keys === 'object' ? sub.keys : {};
  const p256dh = fixedBytes(keys.p256dh, 65);
  const auth = fixedBytes(keys.auth, 16);
  if (!p256dh || p256dh[0] !== 4 || !auth) return null; // 4：没压缩的点
  try {
    crypto.ECDH.convertKey(p256dh, 'prime256v1'); // 不在曲线上的点会抛错
  } catch {
    return null;
  }
  return JSON.stringify({ endpoint: url.href, keys: { p256dh: b64url(p256dh), auth: b64url(auth) } });
}

/** 日志里显示的订阅：推送服务的域名和散列的前几位 */
function subscriptionTag(token) {
  let host = '?';
  try {
    host = new URL(JSON.parse(token).endpoint).hostname;
  } catch {
    /* 不是订阅 */
  }
  return `${host}#${crypto.createHash('sha256').update(String(token)).digest('hex').slice(0, 8)}`;
}

const hkdf = (ikm, salt, info, length) => Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, length));

/**
 * 按 RFC 8291 加密，返回请求体。
 * @param {Buffer} plaintext
 * @param {{ p256dh: string, auth: string }} keys 订阅里的两个公开值
 * @param {{ salt?: Buffer, privateKey?: Buffer }} [fixed] 测试用 RFC 附录 A 的固定值；平时每条都随机
 */
function encrypt(plaintext, keys, fixed = {}) {
  const uaPublic = Buffer.from(keys.p256dh, 'base64url');
  const auth = Buffer.from(keys.auth, 'base64url');
  const salt = fixed.salt || crypto.randomBytes(16);
  const ecdh = crypto.createECDH('prime256v1');
  if (fixed.privateKey) ecdh.setPrivateKey(fixed.privateKey);
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();

  const ikm = hkdf(ecdh.computeSecret(uaPublic), auth, Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]), 32);
  const key = hkdf(ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdf(ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12);
  const cipher = crypto.createCipheriv('aes-128-gcm', key, nonce);
  // 只有一条记录：内容后面接 0x02（最后一条的标记）
  const body = Buffer.concat([cipher.update(plaintext), cipher.update(Buffer.from([2])), cipher.final(), cipher.getAuthTag()]);

  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header[20] = asPublic.length;
  return Buffer.concat([header, asPublic, body]);
}

/**
 * @param {object} opts
 * @param {{ publicKey: string, privateKey: string }} opts.keys generateVapidKeys 的结果
 * @param {string} opts.subject 联系地址，mailto: 或 https://
 * @param {number} [opts.timeoutMs]
 * @param {() => number} [opts.now] 毫秒
 * @param {typeof fetch} [opts.fetch]
 */
function createWebPushClient({ keys, subject, timeoutMs = 10 * 1000, now = Date.now, fetch: fetchImpl = fetch }) {
  const pub = Buffer.from(keys.publicKey, 'base64url');
  const signKey = crypto.createPrivateKey({
    key: { kty: 'EC', crv: 'P-256', x: b64url(pub.subarray(1, 33)), y: b64url(pub.subarray(33)), d: keys.privateKey },
    format: 'jwk',
  });

  /** 推送服务的 origin -> { exp, value } */
  const signed = new Map();

  function authorization(origin) {
    const nowSec = Math.floor(now() / 1000);
    // 剩下的比整个有效期还长，说明服务器的时钟往回拨过：重签
    const usable = (s) => s.exp - nowSec > JWT_TTL_SEC / 2 && s.exp - nowSec <= JWT_TTL_SEC;
    const last = signed.get(origin);
    if (last && usable(last)) return last.value;
    const exp = nowSec + JWT_TTL_SEC;
    const input = `${b64url(JSON.stringify({ typ: 'JWT', alg: 'ES256' }))}.${b64url(JSON.stringify({ aud: origin, exp, sub: subject }))}`;
    const sig = crypto.sign('sha256', Buffer.from(input), { key: signKey, dsaEncoding: 'ieee-p1363' });
    const value = `vapid t=${input}.${b64url(sig)}, k=${keys.publicKey}`;
    signed.delete(origin); // 重签的排到最后
    signed.set(origin, { exp, value });
    if (signed.size > MAX_SIGNED) signed.delete(signed.keys().next().value);
    return value;
  }

  return {
    /** 网页向浏览器订阅时要给的公钥 */
    publicKey: keys.publicKey,

    /**
     * 给一个订阅发一条。对方拒收不抛错；网络错误、超时会抛出，交给调用方。
     * @param {string} token parseSubscription 的结果
     * @param {object} payload 交给 service worker（web/sw.js）的内容
     * @param {{ ttl: number, topic?: string }} opts ttl 是设备离线时推送服务保留多少秒；topic 相同的、还没送到的只留最后一条
     * @returns {Promise<{ ok: boolean, status: number, msg: string, dead: boolean, transient: boolean }>}
     *   dead：这个订阅已经作废，该删；transient：对方出错或限流，过一阵再试
     */
    async send(token, payload, { ttl, topic }) {
      const { endpoint, keys: subKeys } = JSON.parse(token);
      const headers = {
        Authorization: authorization(new URL(endpoint).origin),
        'Content-Type': 'application/octet-stream',
        'Content-Encoding': 'aes128gcm',
        TTL: String(ttl),
        Urgency: 'high',
      };
      if (topic) headers.Topic = crypto.createHash('sha256').update(topic).digest('base64url').slice(0, 32); // 最长 32 个字符
      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers,
        body: encrypt(Buffer.from(JSON.stringify(payload)), subKeys),
        redirect: 'manual', // 不跟着跳到白名单以外的地址去
        signal: AbortSignal.timeout(timeoutMs),
      });
      const msg = await res.text().catch(() => '');
      return {
        ok: res.status >= 200 && res.status < 300,
        status: res.status,
        msg,
        dead: res.status === 404 || res.status === 410,
        transient: res.status === 429 || res.status >= 500,
      };
    },
  };
}

module.exports = { createWebPushClient, generateVapidKeys, parseSubscription, subscriptionTag, encrypt };
