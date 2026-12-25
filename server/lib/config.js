'use strict';
/**
 * 读取并校验信令服务器配置。字段说明见 README 的"配置"一节和 server/config.example.json。
 */
const fs = require('fs');
const path = require('path');

/** 限流参数的默认值，测试里可以覆盖 */
const DEFAULT_LIMITS = {
  codeCooldownSec: 60, // 同一邮箱两次发验证码的最短间隔
  codePerEmailPerDay: 10,
  codePerIpPerHour: 10,
  loginFailPerIp: 10, // 15 分钟窗口内
  loginFailPerEmail: 10,
  loginFailWindowMin: 15,
  wsAuthFailPerIp: 20, // 15 分钟窗口内信令鉴权失败次数
  // 群组管理的一次性票据（docs/03 第 1.8 节）
  ticketsPerUserPerMin: 10, // 同一账号每分钟最多领几张
  ticketMaxPending: 10000, // 内存里没用掉、没过期的票据总数上限
  ticketSecretFailPerIp: 10, // 兑换时共享密钥不对，同一 IP 在 loginFailWindowMin 分钟内最多几次
};

/** 共享密钥放在请求头 Authorization 里，只能是看得见的 ASCII 字符（不含空格） */
const SECRET_RE = /^[\x21-\x7e]+$/;
const SECRET_MIN = 32;
const SECRET_MAX = 512;
/** 网页推送没填 subject 时用的联系地址（推送服务要求有一个） */
const PROJECT_URL = 'https://github.com/liuquan898-creator/RemoteClaude';
/** 本机调试时控制台地址可以是明文 http */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function loadConfig(file) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`读取配置失败: ${file}\n${err.message}\n先在项目根目录运行 "node scripts/init-config.js" 生成配置。`);
  }
  return normalizeConfig(raw, path.dirname(path.resolve(file)));
}

/** 账号总数上限（registration.maxUsers）；没写时返回 null，不限。写错了报错，不能悄悄变成不限 */
function normalizeMaxUsers(registration) {
  if (!registration || registration.maxUsers === undefined) return null;
  const n = registration.maxUsers;
  if (!Number.isInteger(n) || n < 1) throw new Error(`registration.maxUsers 要写成正整数，当前是 ${JSON.stringify(n)}；不想限制就删掉这一项`);
  return n;
}

/**
 * @param {object} raw 配置文件内容
 * @param {string} baseDir 相对路径的基准目录（配置文件所在目录）
 */
function normalizeConfig(raw, baseDir) {
  if (raw.viewerPassword || raw.hostToken) {
    // 协议 1 的字段：现在改为账号登录，这两项不再使用
    console.warn('提示: 配置里的 viewerPassword、hostToken 已不再使用（改为账号登录），可以删掉。');
  }

  const mail = raw.mail && typeof raw.mail === 'object' ? raw.mail : { mode: 'log' };
  const dataDir =
    process.env.RC_DATA_DIR ||
    (raw.dataDir === ':memory:' ? ':memory:' : raw.dataDir ? path.resolve(baseDir, raw.dataDir) : path.join(baseDir, 'data'));

  const cfg = {
    port: Number(process.env.PORT ?? raw.port ?? 8787),
    bind: raw.bind || '127.0.0.1',
    trustProxy: !!raw.trustProxy,
    dataDir,
    webDir: raw.webDir ? path.resolve(baseDir, raw.webDir) : path.resolve(__dirname, '..', '..', 'web'),
    // 安装包发布目录（docs/08）；容器里由环境变量指到只读挂载的目录
    releasesDir:
      process.env.RC_RELEASES_DIR || (raw.releasesDir ? path.resolve(baseDir, raw.releasesDir) : path.join(baseDir, 'releases')),
    registrationOpen: !(raw.registration && raw.registration.open === false),
    maxUsers: normalizeMaxUsers(raw.registration),
    mail: {
      mode: String(mail.mode || 'log'),
      from: mail.from ? String(mail.from) : '',
      // smtp
      host: mail.host ? String(mail.host) : '',
      port: Number(mail.port || 465),
      secure: mail.secure !== false,
      user: mail.user ? String(mail.user) : '',
      pass: mail.pass ? String(mail.pass) : '',
      // tencent-ses
      secretId: mail.secretId ? String(mail.secretId) : '',
      secretKey: mail.secretKey ? String(mail.secretKey) : '',
      region: mail.region ? String(mail.region) : 'ap-guangzhou',
      templateId: mail.templateId ? Number(mail.templateId) : 0,
    },
    iceServers: Array.isArray(raw.iceServers) ? raw.iceServers : [],
    turn: raw.turn && typeof raw.turn === 'object' ? raw.turn : null,
    limits: { ...DEFAULT_LIMITS, ...(raw.limits && typeof raw.limits === 'object' ? raw.limits : {}) },
    push: { huawei: normalizeHuaweiPush(raw.push, baseDir), web: normalizeWebPush(raw.push) },
    agentGroup: normalizeAgentGroup(raw.agentGroup),
  };

  const REQUIRED = {
    'tencent-ses': ['secretId', 'secretKey', 'from', 'templateId'],
    smtp: ['host', 'user', 'pass', 'from'],
    log: [],
    memory: [],
  };
  if (!REQUIRED[cfg.mail.mode]) {
    throw new Error(`mail.mode 只能是 tencent-ses、smtp、log 或 memory，当前是 ${cfg.mail.mode}`);
  }
  const missing = REQUIRED[cfg.mail.mode].filter((k) => !cfg.mail[k]);
  if (missing.length) throw new Error(`mail.mode 为 ${cfg.mail.mode} 时要填 ${missing.join('、')}`);
  return cfg;
}

/**
 * 华为推送（docs/09 第 10 节）。可选：没有 push.huawei、或 enabled 为 false 时不推送。
 * 环境变量 RC_PUSH_HUAWEI_KEY_FILE、RC_PUSH_HUAWEI_PROJECT_ID、RC_PUSH_HUAWEI_CLIENT_ID 优先于配置文件（容器里把密钥文件挂进去用）。
 * 密钥文件在启动时（app.js）读，读不出来服务器起不来。
 * @returns {null | { projectId: string, clientId: string, serviceAccountFile: string, category: string, testMessage: boolean,
 *                    showDetail: boolean, ttl: number, maxPerHour: number, alertDelaySec: number, apiBase: string, timeoutMs: number }}
 */
function normalizeHuaweiPush(push, baseDir) {
  const hw = push && typeof push === 'object' && push.huawei && typeof push.huawei === 'object' ? push.huawei : null;
  const envFile = process.env.RC_PUSH_HUAWEI_KEY_FILE || '';
  const envProject = process.env.RC_PUSH_HUAWEI_PROJECT_ID || '';
  const envClient = process.env.RC_PUSH_HUAWEI_CLIENT_ID || '';
  if (hw && hw.enabled === false) return null;
  if (!hw && !envFile) return null;
  const src = hw || {};
  const serviceAccountFile = envFile
    ? path.resolve(envFile)
    : src.serviceAccountFile
      ? path.resolve(baseDir, String(src.serviceAccountFile))
      : '';
  if (!serviceAccountFile) throw new Error('push.huawei 要填 serviceAccountFile（AppGallery Connect 下载的服务账号密钥文件路径），或设环境变量 RC_PUSH_HUAWEI_KEY_FILE');
  const category = String(src.category || 'MARKETING').toUpperCase();
  if (!/^[A-Z_]+$/.test(category)) throw new Error(`push.huawei.category 不对: ${category}`);
  const ttl = Number(src.ttl ?? 86400);
  if (!Number.isInteger(ttl) || ttl < 1 || ttl > 1296000) throw new Error('push.huawei.ttl 是 1～1296000 的整数（秒）');
  // 审批出现多久还没在电脑上处理才推送（docs/09 第 10 节），0 是一出现就推
  const alertDelaySec = Number(src.alertDelaySec ?? 60);
  // 上限 10 分钟：比"电脑最近的列表"留在内存里的时间（push.js 的 LIST_KEEP_MS，1 小时）短得多，到点时列表一定还在
  if (!Number.isInteger(alertDelaySec) || alertDelaySec < 0 || alertDelaySec > 600) throw new Error('push.huawei.alertDelaySec 是 0～600 的整数（秒）');
  // 撤回通知要用应用的 Client ID（docs/09 第 10 节），不填就不撤回。一长串数字，写成 JSON 数字会丢精度
  if (src.clientId != null && typeof src.clientId !== 'string') throw new Error('push.huawei.clientId 要写成字符串（两边加引号），写成数字会丢精度');
  const clientId = (envClient || src.clientId || '').trim();
  if (clientId && !/^[A-Za-z0-9._-]{1,128}$/.test(clientId)) throw new Error(`push.huawei.clientId 不对: ${clientId}`);
  return {
    // 不填时用密钥文件里的 project_id
    projectId: envProject || (src.projectId ? String(src.projectId) : ''),
    clientId,
    serviceAccountFile,
    category,
    testMessage: src.testMessage !== false,
    // 默认 false：通知只说有一条审批。true 时带工具名、会话名和命令、问题原文，会经过华为服务器、显示在锁屏上
    showDetail: src.showDetail === true,
    ttl,
    maxPerHour: Number(src.maxPerHour) > 0 ? Number(src.maxPerHour) : 60,
    alertDelaySec,
    apiBase: src.apiBase ? String(src.apiBase) : 'https://push-api.cloud.huawei.com',
    timeoutMs: Number(src.timeoutMs) > 0 ? Number(src.timeoutMs) : 10000,
  };
}

/**
 * 网页推送（docs/09 第 13 节）。不用申请、不用填密钥，所以默认就开；push.web.enabled 为 false 时关掉。
 * @returns {null | { subject: string, showDetail: boolean, ttl: number, maxPerHour: number, alertDelaySec: number, timeoutMs: number }}
 */
function normalizeWebPush(push) {
  if (push === false || (push && push.web === false)) return null;
  const src = (push && push.web) ?? {};
  if (typeof src !== 'object' || Array.isArray(src)) throw new Error('push.web 要写成 { ... }，不想要就写 false');
  if (src.enabled === false) return null;
  // 推送服务出问题时联系谁：苹果会检查格式，不对就全部拒收（BadJwtToken）
  const subject = String(src.subject || PROJECT_URL);
  if (!/^(mailto:[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+|https:\/\/[^\s<>]+)$/.test(subject)) {
    throw new Error(`push.web.subject 要写成 mailto:邮箱 或 https:// 开头的网址，中间不能有空格: ${subject}`);
  }
  const ttl = Number(src.ttl ?? 86400);
  if (!Number.isInteger(ttl) || ttl < 1 || ttl > 2419200) throw new Error('push.web.ttl 是 1～2419200 的整数（秒）');
  const alertDelaySec = Number(src.alertDelaySec ?? 60);
  if (!Number.isInteger(alertDelaySec) || alertDelaySec < 0 || alertDelaySec > 600) throw new Error('push.web.alertDelaySec 是 0～600 的整数（秒）');
  return {
    subject,
    // 默认带会话名和问题：内容端到端加密，推送服务看不到；锁屏上显不显示由手机的"显示预览"决定
    showDetail: src.showDetail !== false,
    ttl,
    maxPerHour: Number(src.maxPerHour) > 0 ? Number(src.maxPerHour) : 60,
    alertDelaySec,
    timeoutMs: Number(src.timeoutMs) > 0 ? Number(src.timeoutMs) : 10000,
  };
}

/**
 * 群组管理（AgentGroup）的一次性票据（docs/03 第 1.8 节）。可选：没有 agentGroup、或 enabled 为 false 时没开通，
 * 发票据、兑换票据两个接口都不存在（404），auth-ok 里也不带 agentGroup。
 * 报错信息里不带密钥本身。
 * @returns {null | { url: string, secret: string }}
 */
function normalizeAgentGroup(ag) {
  if (ag == null) return null;
  if (typeof ag !== 'object' || Array.isArray(ag)) throw new Error('agentGroup 要写成 { "url": ..., "secret": ... }');
  if (ag.enabled === false) return null;

  if (typeof ag.url !== 'string' || !ag.url.trim()) throw new Error('agentGroup.url 要填群组管理控制台的地址，例如 https://ag.example.com');
  let u;
  try {
    u = new URL(ag.url.trim());
  } catch {
    throw new Error(`agentGroup.url 不是合法的地址: ${ag.url}`);
  }
  const local = u.protocol === 'http:' && LOCAL_HOSTS.has(u.hostname);
  if (u.protocol !== 'https:' && !local) throw new Error(`agentGroup.url 只能是 https:// 开头（本机调试可以是 http://localhost）: ${ag.url}`);
  // App 会在后面接 /#sso=<票据>，地址里不能已经有 ? 或 #；也不许带用户名密码
  if (/[?#]/.test(ag.url) || u.username || u.password) {
    throw new Error(`agentGroup.url 里不能有 ?、# 或用户名密码: ${ag.url}`);
  }
  const url = (u.origin + u.pathname).replace(/\/+$/, '');

  const secret = typeof ag.secret === 'string' ? ag.secret : '';
  if (secret.length < SECRET_MIN) throw new Error(`agentGroup.secret 至少要 ${SECRET_MIN} 个字符（现在 ${secret.length} 个）`);
  if (secret.length > SECRET_MAX) throw new Error(`agentGroup.secret 最多 ${SECRET_MAX} 个字符（现在 ${secret.length} 个）`);
  if (!SECRET_RE.test(secret)) throw new Error('agentGroup.secret 只能用看得见的 ASCII 字符（字母、数字、标点），不能有空格和中文');
  return { url, secret };
}

module.exports = { loadConfig, normalizeConfig, DEFAULT_LIMITS };
