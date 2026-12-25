'use strict';
/**
 * 把各部分组装成一个 HTTP + WebSocket 服务。server.js 和自动化测试都从这里创建。
 */
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { Store } = require('./store');
const { createMailer } = require('./mailer');
const { AuthService } = require('./auth');
const { Hub } = require('./hub');
const { WakerService } = require('./wakers');
const { createHandler, clientIp } = require('./http');
const { createReleases } = require('./releases');
const { PushService, WebPushService, PushGroup } = require('./push');
const { TicketService } = require('./tickets');
const { createHuaweiPushClient, loadServiceAccount } = require('./huawei-push');
const { createWebPushClient, generateVapidKeys } = require('./web-push');

/**
 * 按配置创建华为推送客户端；没配置时返回 null。配置了但密钥文件读不出来（不存在、不是 JSON、缺字段）时抛错，
 * 服务器起不来——和配置写错一样处理：开了推送却悄悄不推，比起不来更难发现。
 */
function createHuaweiClient(hw, log, now, fetchImpl) {
  if (!hw) return null;
  let account;
  try {
    account = loadServiceAccount(hw.serviceAccountFile);
  } catch (err) {
    throw new Error(
      `${err.message}\n` +
        '检查 push.huawei.serviceAccountFile（或环境变量 RC_PUSH_HUAWEI_KEY_FILE）是否指向 AppGallery Connect 下载的服务账号密钥 JSON；' +
        '暂时不用推送就把 push.huawei.enabled 设为 false。'
    );
  }
  const projectId = hw.projectId || account.projectId;
  if (!projectId) throw new Error(`没填 push.huawei.projectId，密钥文件 ${hw.serviceAccountFile} 里也没有 project_id`);
  if (hw.projectId && account.projectId && hw.projectId !== account.projectId) {
    log(`警告: push.huawei.projectId（${hw.projectId}）和密钥文件里的 project_id（${account.projectId}）不一致，推送多半会被拒（80300002）`);
  }
  return createHuaweiPushClient({ projectId, clientId: hw.clientId, account, apiBase: hw.apiBase, timeoutMs: hw.timeoutMs, now, fetch: fetchImpl });
}

/**
 * 配置有问题（比如推送密钥文件读不出来）时抛错。
 * @param {ReturnType<import('./config').normalizeConfig>} cfg
 * @param {{ log?: (...args:any[]) => void, now?: () => number, fetch?: typeof fetch,
 *           timers?: { setTimeout: Function, clearTimeout: Function }, wakeTimeoutMs?: number }} [opts]
 *   now、fetch、timers 只给推送用（测试里换成假的时钟、假的华为接口和手动触发的定时器）；
 *   wakeTimeoutMs 是开机指令等开机器回执的时间，测试里调短
 */
function createApp(cfg, opts = {}) {
  const log = opts.log || ((...a) => console.log(new Date().toISOString(), ...a));
  const now = opts.now || Date.now;
  const hw = cfg.push && cfg.push.huawei;
  // 先于打开数据库：读不出密钥时直接抛错，不留下打开着的数据库
  const huawei = createHuaweiClient(hw, log, now, opts.fetch || fetch);
  const store = new Store(cfg.dataDir === ':memory:' ? ':memory:' : path.join(cfg.dataDir, 'remote-claude.db'));
  const mailer = createMailer(cfg.mail, log);

  /** TURN 临时凭据按 coturn 的 use-auth-secret 规则签发 */
  function iceServers() {
    const list = cfg.iceServers.slice();
    const t = cfg.turn;
    if (t && t.secret && Array.isArray(t.urls) && t.urls.length) {
      const username = String(Math.floor(Date.now() / 1000) + Number(t.ttlSeconds || 86400));
      const credential = crypto.createHmac('sha1', t.secret).update(username).digest('base64');
      list.push({ urls: t.urls, username, credential });
    }
    return list;
  }

  let hub = null;
  const auth = new AuthService({
    store,
    mailer,
    registrationOpen: cfg.registrationOpen,
    maxUsers: cfg.maxUsers,
    limits: cfg.limits,
    log,
    onRevoke: (ids, userId) => hub && hub.revoke(ids, userId),
    onRevokeWakers: (ids, userId) => hub && hub.revokeWakers(ids, userId),
  });
  const pushOpts = { store, log, now, ...(opts.timers ? { timers: opts.timers } : {}) };
  const push = new PushService({ ...pushOpts, huawei, options: hw || {} });
  const web = cfg.push && cfg.push.web;
  const webClient = web
    ? createWebPushClient({
        keys: JSON.parse(store.serverKey('vapid', () => JSON.stringify(generateVapidKeys()), now())),
        subject: web.subject,
        timeoutMs: web.timeoutMs,
        now,
        fetch: opts.fetch || fetch,
      })
    : null;
  const webPush = new WebPushService({ ...pushOpts, client: webClient, options: web || {} });
  const tickets = new TicketService({ config: cfg.agentGroup, auth, limits: cfg.limits, log, now });
  const wakers = new WakerService({ store, log, now });
  hub = new Hub({
    auth,
    iceServers,
    limits: cfg.limits,
    log,
    push: new PushGroup([push, webPush]),
    webPushKey: webClient ? webClient.publicKey : '',
    store,
    wakers,
    now,
    agentGroup: tickets.enabled,
    ...(opts.wakeTimeoutMs ? { wakeTimeoutMs: opts.wakeTimeoutMs } : {}),
  });
  for (const p of [push, webPush]) p.onTokensChanged = (userId) => hub.syncPushViewer(userId);

  const releases = createReleases({ dir: cfg.releasesDir, auth, log });
  const server = http.createServer(createHandler({ auth, webDir: cfg.webDir, trustProxy: cfg.trustProxy, log, releases, tickets }));
  const wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 });

  server.on('upgrade', (req, socket, head) => {
    let pathname = '';
    try {
      pathname = new URL(req.url, 'http://x').pathname;
    } catch {
      /* ignore */
    }
    if (pathname !== '/ws') {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => hub.attach(ws, clientIp(req, cfg.trustProxy)));
  });

  const heartbeat = setInterval(() => hub.heartbeat(wss.clients), 30 * 1000);
  const cleanup = setInterval(() => {
    auth.cleanup();
    tickets.cleanup();
    push.cleanup();
    webPush.cleanup();
    hub.syncAllPushViewers();
  }, 3600 * 1000);
  heartbeat.unref();
  cleanup.unref();

  return {
    server,
    auth,
    hub,
    store,
    mailer,
    push,
    webPush,
    tickets,
    listen(port, host) {
      return new Promise((resolve) => server.listen(port, host, () => resolve(server.address())));
    },
    close() {
      clearInterval(heartbeat);
      clearInterval(cleanup);
      hub.shutdown();
      push.close();
      webPush.close();
      for (const ws of wss.clients) ws.terminate();
      return new Promise((resolve) => {
        server.close(() => {
          store.close();
          resolve();
        });
        server.closeAllConnections();
      });
    },
  };
}

module.exports = { createApp };
