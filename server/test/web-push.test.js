'use strict';
/**
 * 网页推送（docs/09 第 13 节，协议 2.10）：加密、签名、订阅的检查；用假的推送服务走一遍登记、推送、重推、删失效订阅；
 * 网页那边的后台脚本 web/sw.js。
 */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { startServer, connect, auth } = require('./helpers');
const { createWebPushClient, generateVapidKeys, parseSubscription, subscriptionTag, encrypt } = require('../lib/web-push');
const { normalizeConfig } = require('../lib/config');
const { Store } = require('../lib/store');
const { WebPushService } = require('../lib/push');

const APPLE = 'https://web.push.apple.com/';
const unb64 = (s) => Buffer.from(s, 'base64url');

/** 一台假设备：自己的密钥对、交给服务器的订阅，和按 RFC 8291 接收方的算法解密 */
function device(name, base = APPLE) {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const secret = crypto.randomBytes(16);
  const endpoint = base + name;
  const token = JSON.stringify({ endpoint, expirationTime: null, keys: { p256dh: ecdh.getPublicKey('base64url'), auth: secret.toString('base64url') } });
  return { endpoint, token, stored: parseSubscription(token), open: (body) => JSON.parse(decrypt(body, ecdh, secret)) };
}

function decrypt(body, ecdh, secret) {
  const salt = body.subarray(0, 16);
  const recordSize = body.readUInt32BE(16);
  const asPublic = body.subarray(21, 21 + body[20]);
  const record = body.subarray(21 + body[20]);
  assert.ok(record.length <= recordSize);
  const hkdf = (ikm, s, info, n) => Buffer.from(crypto.hkdfSync('sha256', ikm, s, info, n));
  const ikm = hkdf(ecdh.computeSecret(asPublic), secret, Buffer.concat([Buffer.from('WebPush: info\0'), ecdh.getPublicKey(), asPublic]), 32);
  const d = crypto.createDecipheriv('aes-128-gcm', hkdf(ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16), hkdf(ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  d.setAuthTag(record.subarray(-16));
  const plain = Buffer.concat([d.update(record.subarray(0, -16)), d.final()]);
  assert.equal(plain.at(-1), 2, '最后一条记录的标记');
  return plain.subarray(0, -1);
}

/** 假的推送服务：记下请求，按 reply(url) 回（返回 Error 就当网络不通） */
function fakePush() {
  const requests = [];
  const fake = { requests, reply: () => 201, of: (d) => requests.filter((r) => r.url === d.endpoint) };
  fake.fetch = async (url, init) => {
    requests.push({ url: String(url), headers: init.headers, body: Buffer.from(init.body), init });
    const r = await fake.reply(String(url));
    if (r instanceof Error) throw r;
    return new Response(r === 201 ? null : '{"reason":"test"}', { status: r });
  };
  return fake;
}

async function until(cond, ms = 2000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('等太久了');
    await new Promise((r) => setTimeout(r, 5));
  }
}
const pause = (ms = 60) => new Promise((r) => setTimeout(r, ms));

/** 手动触发的定时器 */
function manualTimers() {
  const all = [];
  return {
    get pending() { return all.filter((x) => !x.done); },
    setTimeout(fn, ms) { const x = { fn, ms, done: false }; all.push(x); return x; },
    clearTimeout(x) { if (x) x.done = true; },
    async fire() { const x = all.find((y) => !y.done); assert.ok(x, '没有在等的定时器'); x.done = true; await x.fn(); },
  };
}

/** 起服务器，一个账号、一台电脑、一个控制端（web 是 push.web 的配置） */
async function setup(t, { web = {}, timers, clock } = {}) {
  const fake = fakePush();
  const logs = [];
  const s = await startServer(
    { push: { web: { alertDelaySec: 0, ...web } } },
    { fetch: fake.fetch, log: (...a) => logs.push(a.join(' ')), ...(timers ? { timers } : {}), ...(clock ? { now: () => clock.t } : {}) }
  );
  t.after(() => s.close());
  const viewerToken = await s.register('a@example.com', 'password-123');
  const hostToken = (await s.login('a@example.com', 'password-123', 'host', 'pc-a', '电脑')).body.token;
  const viewer = await connect(s.wsUrl, auth('viewer', viewerToken));
  const hello = await viewer.next('auth-ok');
  const host = await connect(s.wsUrl, auth('host', hostToken));
  await host.next('auth-ok');
  const register = async (d, extra = {}, from = viewer) => {
    from.send(JSON.stringify({ type: 'push-register', platform: 'web', token: d.token, ...extra }));
    return from.next('push-register-result');
  };
  const approvals = (...list) => host.send(JSON.stringify({ type: 'approvals', to: 'push', list }));
  return { s, fake, logs, viewer, viewerToken, host, hello, register, approvals };
}

const question = (id) => ({ id, kind: 'ask', title: '改网页', questions: [{ question: '先改哪一个？' }] });
const permission = (id) => ({ id, kind: 'permission', title: '改网页', tool: 'Bash', description: '跑测试' });

test('加密结果和 RFC 8291 附录 A 的例子一字不差', () => {
  const body = encrypt(
    Buffer.from('When I grow up, I want to be a watermelon'),
    { p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', auth: 'BTBZMqHH6r4Tts7J_aSIgg' },
    { salt: unb64('DGv6ra1nlYgDCS1FRnbzlw'), privateKey: unb64('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw') }
  );
  assert.equal(
    body.toString('base64url'),
    'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN'
  );
});

test('发出的请求：签名验得过、必需的头齐全、只有那台设备解得开；签名有效期过半才换', async () => {
  const keys = generateVapidKeys();
  assert.equal(unb64(keys.publicKey).length, 65);
  assert.equal(unb64(keys.privateKey).length, 32);
  const clock = { t: Date.UTC(2026, 11, 24) };
  const fake = fakePush();
  const client = createWebPushClient({ keys, subject: 'https://example.com', now: () => clock.t, fetch: fake.fetch });
  const d = device('one');
  const send = async () => {
    const r = await client.send(d.stored, { title: '标题' }, { ttl: 60, topic: 'a'.repeat(64) });
    assert.deepEqual([r.ok, r.dead, r.transient], [true, false, false]);
    return fake.requests.at(-1);
  };
  const req = await send();
  assert.deepEqual(d.open(req.body), { title: '标题' });
  assert.throws(() => device('two').open(req.body), '别的设备解不开');
  assert.equal(req.init.method, 'POST');
  assert.equal(req.init.redirect, 'manual');
  assert.equal(req.headers.TTL, '60');
  assert.equal(req.headers.Urgency, 'high');
  assert.equal(req.headers['Content-Encoding'], 'aes128gcm');
  assert.match(req.headers.Topic, /^[A-Za-z0-9_-]{32}$/, '苹果规定最长 32 个字符');

  const [, jwt, k] = /^vapid t=(\S+), k=(\S+)$/.exec(req.headers.Authorization);
  assert.equal(k, keys.publicKey);
  const [h, p, sig] = jwt.split('.');
  assert.deepEqual(JSON.parse(unb64(h)), { typ: 'JWT', alg: 'ES256' });
  assert.deepEqual(JSON.parse(unb64(p)), { aud: 'https://web.push.apple.com', exp: clock.t / 1000 + 12 * 3600, sub: 'https://example.com' });
  const pub = unb64(k);
  const key = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: pub.subarray(1, 33).toString('base64url'), y: pub.subarray(33).toString('base64url') }, format: 'jwk' });
  assert.ok(crypto.verify('sha256', Buffer.from(`${h}.${p}`), { key, dsaEncoding: 'ieee-p1363' }, unb64(sig)));

  const first = req.headers.Authorization;
  clock.t += 5 * 3600 * 1000;
  assert.equal((await send()).headers.Authorization, first, '一小时内换好几次会被苹果拒收');
  clock.t += 2 * 3600 * 1000;
  assert.notEqual((await send()).headers.Authorization, first);
  clock.t -= 24 * 3600 * 1000;
  const back = JSON.parse(unb64((await send()).headers.Authorization.split('.')[1]));
  assert.equal(back.exp, clock.t / 1000 + 12 * 3600, '时钟往回拨过也重签，不然有效期会超过 24 小时');
});

test('推送服务的回复：404、410 是订阅作废，429、5xx 过一阵再试，其它的不再试', async () => {
  const fake = fakePush();
  const client = createWebPushClient({ keys: generateVapidKeys(), subject: 'https://example.com', fetch: fake.fetch });
  for (const [status, ...want] of [[201, true, false, false], [400, false, false, false], [403, false, false, false], [404, false, true, false], [410, false, true, false], [429, false, false, true], [503, false, false, true]]) {
    fake.reply = () => status;
    const r = await client.send(device('x').stored, {}, { ttl: 60 });
    assert.deepEqual([r.ok, r.dead, r.transient], want, String(status));
  }
});

test('签名只存最近签过的 256 个地址，子域名再多也不会一直涨', async () => {
  const fake = fakePush();
  const client = createWebPushClient({ keys: generateVapidKeys(), subject: 'https://example.com', fetch: fake.fetch });
  const send = async (host) => {
    await client.send(device('x', `https://${host}.push.apple.com/`).stored, {}, { ttl: 60 });
    return fake.requests.at(-1).headers.Authorization;
  };
  const first = await send('web');
  for (let i = 0; i < 255; i++) await send('h' + i);
  assert.equal(await send('web'), first);
  await send('h255');
  assert.notEqual(await send('web'), first);
});

test('订阅的检查：只认四家推送服务的 https 地址，密钥不对的不收', () => {
  const good = JSON.parse(device('x').token);
  const parse = (over) => parseSubscription(JSON.stringify({ ...good, ...over }));
  const stored = parse({});
  assert.deepEqual(JSON.parse(stored), { endpoint: good.endpoint, keys: good.keys });
  assert.equal(parseSubscription(stored), stored, '整理过的再交进来不变');
  for (const endpoint of ['https://fcm.googleapis.com/fcm/send/a:b', 'https://jmt17.google.com/fcm/send/a', 'https://updates.push.services.mozilla.com/wpush/v2/x', 'https://wns2-par02p.notify.windows.com/w/?token=x', 'https://api.push.apple.com/x']) {
    assert.ok(parse({ endpoint }), endpoint);
  }
  for (const endpoint of [
    'http://web.push.apple.com/x', 'https://127.0.0.1/x', 'https://localhost/x', 'https://example.com/x', 'https://web.push.apple.com.example.com/x',
    'https://evilpush.apple.com/x', 'https://attacker.example#.notify.windows.com/x', 'https://web.push.apple.com@evil.example/x', 'https://web.push.apple.com:8443/x', 'https://u:p@web.push.apple.com/x', 'https://example.com/web.push.apple.com',
    `https://${'a'.repeat(90)}.push.apple.com/x`, '', 1, null,
  ]) assert.equal(parse({ endpoint }), null, String(endpoint));
  assert.equal(parse({ keys: undefined }), null);
  assert.equal(parse({ keys: { ...good.keys, auth: 'AAAA' } }), null);
  assert.equal(parse({ keys: { ...good.keys, p256dh: Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]).toString('base64url') } }), null, '不在曲线上的点');
  const hybrid = unb64(good.keys.p256dh);
  hybrid[0] = 6 + (hybrid[64] & 1);
  assert.equal(parse({ keys: { ...good.keys, p256dh: hybrid.toString('base64url') } }), null, '标准只许没压缩的写法');
  for (const bad of [null, 1, '', '{', 'null', '[]', '"x"', device('a'.repeat(3000)).token]) assert.equal(parseSubscription(bad), null);
  assert.match(subscriptionTag(stored), /^web\.push\.apple\.com#[0-9a-f]{8}$/);
});

test('打开通知：auth-ok 带公钥，登记后收到一条确认；有新的提问、审批各推一次，同一条不重推', async (t) => {
  const x = await setup(t);
  assert.equal(unb64(x.hello.webPushKey).length, 65);
  const d = device('phone');
  assert.deepEqual(await x.register(d, { test: true }), { type: 'push-register-result', ok: true });
  assert.equal((await x.host.next('viewer-join')).id, 'push', '电脑从这时起把审批列表发过来');
  await until(() => x.fake.requests.length === 1);
  assert.deepEqual(d.open(x.fake.requests[0].body), { approvalId: '', hostId: '', kind: 'test', title: '通知已打开', body: '以后有新的提问和审批，会这样提醒你' });
  assert.ok(!('Topic' in x.fake.requests[0].headers));

  assert.equal((await x.register(d)).ok, true); // 每次重连都会再登记，不带 test 就不发确认
  x.approvals(question('q1'));
  await until(() => x.fake.requests.length === 2);
  assert.deepEqual(d.open(x.fake.requests[1].body), { approvalId: 'q1', hostId: 'pc-a', kind: 'ask', title: 'Claude 有问题要问你', body: '改网页：先改哪一个？' });
  x.approvals(question('q1'), permission('p1'));
  await until(() => x.fake.requests.length === 3);
  assert.equal(d.open(x.fake.requests[2].body).title, 'Claude 要你审批：Bash');
  x.approvals(question('q1'));
  x.approvals(question('q1'), permission('p1'));
  await pause();
  assert.equal(x.fake.requests.length, 3);
  assert.ok(!x.logs.some((l) => l.includes(d.endpoint)), '日志里不出现整个推送地址');
});

test('配置里的 showDetail、ttl 用上了：关掉细节时通知里没有会话名和问题', async (t) => {
  const x = await setup(t, { web: { showDetail: false, ttl: 1234 } });
  const d = device('phone');
  await x.register(d);
  x.approvals(question('q1'));
  await until(() => x.fake.requests.length === 1);
  const { title, body } = d.open(x.fake.requests[0].body);
  assert.deepEqual([title, body], ['Claude 有问题要问你', '打开 App 查看']);
  assert.equal(x.fake.requests[0].headers.TTL, '1234');
});

test('同一个浏览器换了新订阅，旧的不再推', async (t) => {
  const x = await setup(t);
  const [old, now] = [device('old'), device('new')];
  await x.register(old);
  await x.register(now);
  x.approvals(question('q1'));
  await until(() => x.fake.requests.length === 1);
  await pause();
  assert.deepEqual(x.fake.requests.map((r) => r.url), [now.endpoint]);
});

test('关掉通知、退出登录以后不再推', async (t) => {
  const x = await setup(t);
  const d = device('phone');
  await x.register(d);
  assert.equal((await x.host.next('viewer-join')).id, 'push');
  x.viewer.send(JSON.stringify({ type: 'push-unregister', token: d.token }));
  assert.equal((await x.host.next('viewer-leave')).id, 'push');
  await x.register(d);
  assert.equal((await x.host.next('viewer-join')).id, 'push');
  await x.s.post('/api/auth/logout', {}, { token: x.viewerToken });
  x.approvals(question('q1'));
  await pause();
  assert.equal(x.fake.requests.length, 0);
});

test('账号之间不串：只推给自己的设备，注销不了别人的；同一个浏览器换了账号登录，原来的账号不再推', async (t) => {
  const x = await setup(t);
  const viewerB = await connect(x.s.wsUrl, auth('viewer', await x.s.register('b@example.com', 'password-123', { deviceId: 'phone-b' })));
  await viewerB.next('auth-ok');
  const hostB = await connect(x.s.wsUrl, auth('host', (await x.s.login('b@example.com', 'password-123', 'host', 'pc-b', '乙的电脑')).body.token));
  await hostB.next('auth-ok');
  const approvalsB = (...list) => hostB.send(JSON.stringify({ type: 'approvals', to: 'push', list }));
  const [a, b] = [device('a'), device('b')];
  const ids = (d) => x.fake.of(d).map((r) => d.open(r.body).approvalId);
  await x.register(a);
  await x.register(b, {}, viewerB);
  viewerB.send(JSON.stringify({ type: 'push-unregister', token: a.token }));
  approvalsB(question('b1'));
  await until(() => x.fake.requests.length === 1);
  x.approvals(question('a1'));
  await until(() => x.fake.requests.length === 2);
  assert.deepEqual([ids(a), ids(b)], [['a1'], ['b1']]);

  await x.register(a, {}, viewerB);
  assert.equal((await x.host.next('viewer-leave')).id, 'push');
  x.approvals(question('a1'), question('a2'));
  approvalsB(question('b1'), question('b2'));
  await until(() => x.fake.requests.length === 3);
  await pause();
  assert.deepEqual([ids(a), ids(b)], [['a1', 'b2'], ['b1']]);
});

test('默认等 60 秒：这期间在电脑上处理掉了就不推', async (t) => {
  const timers = manualTimers();
  const clock = { t: Date.now() };
  const x = await setup(t, { web: { alertDelaySec: undefined }, timers, clock });
  const d = device('phone');
  await x.register(d);
  x.approvals(question('q1'), question('q2'));
  await until(() => timers.pending.length === 1);
  assert.equal(timers.pending[0].ms, 60 * 1000);
  clock.t += 30 * 1000;
  x.approvals(question('q2'));
  await until(() => timers.pending[0].ms === 30 * 1000);
  clock.t += 30 * 1000;
  await timers.fire();
  await pause();
  assert.deepEqual(x.fake.requests.map((r) => d.open(r.body).approvalId), ['q2']);
});

test('60 秒到点时数据库正好出错：电脑再发同样的列表时补推', async (t) => {
  const timers = manualTimers();
  const clock = { t: Date.now() };
  const x = await setup(t, { web: { alertDelaySec: 60 }, timers, clock });
  await x.register(device('phone'));
  x.approvals(question('q1'));
  await until(() => timers.pending.length === 1);
  const { store } = x.s.app;
  const real = store.markNotifiedBatch;
  store.markNotifiedBatch = () => { throw new Error('database is locked'); };
  clock.t += 60 * 1000;
  await timers.fire();
  store.markNotifiedBatch = real;
  x.approvals(question('q1'));
  await until(() => x.fake.requests.length === 1);
});

test('几台设备有的推到、有的没推到：只给没推到的重推', async (t) => {
  const timers = manualTimers();
  const x = await setup(t, { timers });
  const [a, b] = [device('a'), device('b')];
  await x.register(a);
  const other = await connect(x.s.wsUrl, auth('viewer', (await x.s.login('a@example.com', 'password-123', 'viewer', 'phone-2', '另一台')).body.token));
  await other.next('auth-ok');
  await x.register(b, {}, other);
  x.fake.reply = (url) => (url === b.endpoint ? 503 : 201);
  x.approvals(question('q1'));
  await until(() => timers.pending.length === 1);
  assert.equal(timers.pending[0].ms, 30 * 1000);
  x.approvals(question('q1'), question('q2')); // 等着的时候来了新的一条：旧的那条不跟着又推一遍
  await until(() => x.fake.requests.length === 4 && timers.pending.length === 2);
  assert.deepEqual(x.fake.of(a).map((r) => a.open(r.body).approvalId), ['q1', 'q2']);
  x.fake.reply = () => 201;
  await timers.fire();
  await timers.fire();
  assert.deepEqual(x.fake.of(a).length, 2, '推到过的不再响');
  assert.deepEqual(x.fake.of(b).map((r) => b.open(r.body).approvalId), ['q1', 'q2', 'q1', 'q2']);
  assert.equal(timers.pending.length, 0);
  assert.equal(x.s.app.webPush.partial.size, 0);
  x.approvals(question('q1'));
  await pause();
  assert.equal(x.fake.requests.length, 6);
});

/** 两台设备，b 推不到；返回等着重推时的状态 */
async function oneUnreachable(t, web, clock) {
  const timers = manualTimers();
  const x = await setup(t, { timers, web, clock });
  const [a, b] = [device('a'), device('b')];
  await x.register(a);
  const other = await connect(x.s.wsUrl, auth('viewer', (await x.s.login('a@example.com', 'password-123', 'viewer', 'phone-2', '另一台')).body.token));
  await other.next('auth-ok');
  await x.register(b, {}, other);
  x.fake.reply = (url) => (url === b.endpoint ? 503 : 201);
  x.approvals(question('q1'));
  await until(() => timers.pending.length === 1);
  return { ...x, timers, a, b, ids: (d) => x.fake.of(d).map((r) => d.open(r.body).approvalId) };
}

test('一台设备一直推不到：给它重推不占每小时的条数，另一台照样收到新的', async (t) => {
  const x = await oneUnreachable(t, { maxPerHour: 2 });
  for (let i = 0; i < 3; i++) {
    await until(() => x.timers.pending.length === 1);
    await x.timers.fire();
  }
  assert.equal(x.fake.of(x.b).length, 4);
  x.approvals(question('q1'), question('q2'));
  await until(() => x.fake.of(x.a).length === 2);
  assert.deepEqual(x.ids(x.a), ['q1', 'q2']);
});

test('等着重推时电脑断线又连上：没推到的那台补到，推到过的不再响', async (t) => {
  const x = await oneUnreachable(t);
  const push = x.s.app.webPush;
  push.hostGone(1, 'pc-a');
  assert.equal(x.timers.pending.length, 0);
  x.fake.reply = () => 201;
  push.hostOnline(1, 'pc-a');
  x.approvals(question('q1'), question('q2'));
  await until(() => x.fake.requests.length === 5);
  await pause();
  assert.deepEqual(x.ids(x.a), ['q1', 'q2']);
  assert.deepEqual(x.ids(x.b), ['q1', 'q1', 'q2']);
  assert.equal(push.partial.size, 0);
});

test('一台推到、另一台的请求还没回来时电脑断线：重连后补给没推到的那台', async (t) => {
  const timers = manualTimers();
  const x = await setup(t, { timers });
  const [a, b] = [device('a'), device('b')];
  await x.register(a);
  const other = await connect(x.s.wsUrl, auth('viewer', (await x.s.login('a@example.com', 'password-123', 'viewer', 'phone-2', '另一台')).body.token));
  await other.next('auth-ok');
  await x.register(b, {}, other);
  let answer;
  x.fake.reply = (url) => (url === b.endpoint ? new Promise((r) => { answer = r; }) : 201);
  x.approvals(question('q1'));
  await until(() => x.fake.requests.length === 2);
  const push = x.s.app.webPush;
  push.hostGone(1, 'pc-a');
  answer(503);
  await until(() => timers.pending.length === 1);
  await timers.fire();
  push.cleanup(); // 每小时一次的清理正好在下线期间
  x.fake.reply = () => 201;
  push.hostOnline(1, 'pc-a');
  x.approvals(question('q1'));
  await until(() => x.fake.requests.length === 3);
  await pause();
  assert.deepEqual([x.fake.of(a).length, x.fake.of(b).length], [1, 2]);
  assert.equal(push.partial.size, 0);
});

test('补推的请求还没回来时来了新列表：不给同一台再发一遍', async (t) => {
  const x = await oneUnreachable(t);
  let answer;
  x.fake.reply = (url) => (url === x.b.endpoint && !answer ? new Promise((r) => { answer = r; }) : 201);
  const firing = x.timers.fire();
  await until(() => answer);
  x.approvals(question('q1'), question('q2'));
  await until(() => x.fake.of(x.b).length === 3);
  await pause();
  assert.deepEqual([x.ids(x.a), x.ids(x.b)], [['q1', 'q2'], ['q1', 'q1', 'q2']]);
  answer(201);
  await firing;
});

test('有一台响过的审批，记录一直留着：重连时正好清理、下线超过一天、服务器重启、每小时推满，都不会再响', async (t) => {
  const clock = { t: Date.now() };
  const reconnect = (x) => {
    x.s.app.webPush.hostGone(1, 'pc-a');
    x.fake.reply = () => 201;
    x.s.app.webPush.hostOnline(1, 'pc-a');
  };
  const got = async (x, a, b) => {
    await until(() => x.fake.requests.length >= a.length + b.length);
    await pause();
    assert.deepEqual([x.ids(x.a), x.ids(x.b)], [a, b]);
  };

  const cleaned = await oneUnreachable(t, {}, clock);
  reconnect(cleaned);
  cleaned.s.app.webPush.cleanup(); // 电脑连上了、还没发来列表
  cleaned.approvals(); // 被控端刚启动，先发一份空的
  cleaned.approvals(question('q1'));
  await got(cleaned, ['q1'], ['q1', 'q1']);

  const capped = await oneUnreachable(t, { maxPerHour: 1 }, clock);
  reconnect(capped);
  capped.approvals(question('q1'), question('q2'));
  await got(capped, ['q1'], ['q1']);
  clock.t += 61 * 60 * 1000;
  capped.s.app.webPush.cleanup();
  capped.approvals(question('q1'), question('q2'));
  await got(capped, ['q1', 'q2'], ['q1', 'q1', 'q2']);

  // 下面两种，没推到的那台补不到 q1 了，新的照样收得到
  const day = await oneUnreachable(t, {}, clock);
  day.s.app.webPush.hostGone(1, 'pc-a');
  clock.t += 25 * 3600 * 1000;
  day.s.app.webPush.cleanup();
  reconnect(day);
  day.approvals(question('q1'), question('q2'));
  await got(day, ['q1', 'q2'], ['q1', 'q2']);

  const old = await oneUnreachable(t);
  old.s.app.webPush.hostGone(1, 'pc-a');
  const sent = [];
  const client = { send: async (token, payload) => sent.push(payload.approvalId) && { ok: true } };
  const restarted = new WebPushService({ store: old.s.app.store, client, options: { alertDelaySec: 0 } });
  await restarted.onApprovals(1, 'pc-a', [question('q1')]);
  assert.deepEqual(sent, []);
  await restarted.onApprovals(1, 'pc-a', [question('q1'), question('q2')]);
  assert.deepEqual(sent, ['q2', 'q2']);
});

test('都没推到：网络不通时重推 3 次为止，之后电脑再发列表时补推', async (t) => {
  const timers = manualTimers();
  const x = await setup(t, { timers });
  await x.register(device('a'));
  x.fake.reply = () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  x.approvals(question('q1'));
  for (const ms of [30, 120, 600]) {
    await until(() => timers.pending.length === 1);
    assert.equal(timers.pending[0].ms, ms * 1000);
    await timers.fire();
  }
  assert.equal(x.fake.requests.length, 4);
  assert.equal(timers.pending.length, 0);
  assert.ok(x.logs.some((l) => l.includes('ECONNREFUSED')));
  x.fake.reply = () => 201;
  x.approvals(question('q1'));
  await until(() => x.fake.requests.length === 5);
});

test('苹果说订阅失效（410）就删掉，不重推；电脑那边的虚拟控制端也撤掉；400 只记日志', async (t) => {
  const timers = manualTimers();
  const x = await setup(t, { timers });
  await x.register(device('a'));
  await x.host.next('viewer-join');
  x.fake.reply = () => 400;
  x.approvals(question('q1'));
  await until(() => x.logs.some((l) => l.includes('HTTP 400')));
  assert.equal(x.s.app.store.pushTokens(1, 'web').length, 1);
  x.fake.reply = () => 410;
  x.approvals(question('q1'), question('q2'));
  assert.equal((await x.host.next('viewer-leave')).id, 'push');
  assert.equal(x.s.app.store.pushTokens(1, 'web').length, 0);
  assert.equal(timers.pending.length, 0);
});

test('订阅已经失效、浏览器还留着：告诉网页换一个，不会一直以为开着', async (t) => {
  const timers = manualTimers();
  const x = await setup(t, { timers });
  const [old, now] = [device('old'), device('new')];
  let last;
  x.fake.reply = (url) => (url === old.endpoint ? 410 : 201);
  assert.equal((await x.register(old, { test: true })).ok, true);
  await until(() => timers.pending.length === 1);
  assert.equal(x.s.app.store.pushTokens(1, 'web').length, 1, '只说了一次失效，先不当真');
  await timers.fire();
  assert.deepEqual(await x.viewer.next('push-register-result'), { type: 'push-register-result', ok: false, error: 'gone', token: old.token });
  assert.deepEqual(await x.register(old), { type: 'push-register-result', ok: false, error: 'gone', token: old.token }, '重连后又拿它来登记');
  assert.equal(x.s.app.store.pushTokens(1, 'web').length, 0);
  assert.equal((await x.register(now, { test: true })).ok, true);
  await until(() => x.fake.of(now).length === 1);
  for (let i = 0; i < 30; i++) last = await x.register(old);
  assert.equal(last.error, 'rate-limited', '拿失效的反复登记也算次数');
});

test('刚订好的地址推送服务先说失效、过一会儿才认：等等再试，不让网页白换一个；等的时候关掉了就不发', async (t) => {
  const timers = manualTimers();
  const x = await setup(t, { timers });
  const d = device('a');
  const codes = [410, 201, 410, 410];
  x.fake.reply = () => codes.shift();
  assert.equal((await x.register(d, { test: true })).ok, true);
  await until(() => timers.pending.length === 1);
  assert.equal(timers.pending[0].ms, 15000);
  await timers.fire();
  await until(() => x.fake.of(d).length === 2);
  assert.deepEqual(await x.register(d), { type: 'push-register-result', ok: true }, '没有当成失效，中间也没有来过 gone');

  await x.register(d, { test: true });
  await until(() => timers.pending.length === 1);
  x.viewer.send(JSON.stringify({ type: 'push-unregister', token: d.token }));
  await until(() => x.s.app.store.pushTokens(1, 'web').length === 0);
  await timers.fire();
  await pause();
  assert.equal(x.fake.of(d).length, 3);

  await x.register(d, { test: true });
  await until(() => timers.pending.length === 1);
  let answer;
  x.fake.reply = () => new Promise((r) => { answer = () => r(410); });
  await x.register(d, { test: true });
  await until(() => answer);
  x.s.app.webPush.close(); // 服务器关掉时不再等，还没回话的也不再等
  assert.equal(timers.pending.length, 0);
  answer();
  await pause();
  assert.equal(timers.pending.length, 0);
});

test('确认通知等着再试时，审批推到它已经按失效删了、网页重连过：照样告诉网页换一个', async (t) => {
  const timers = manualTimers();
  const x = await setup(t, { timers });
  const d = device('a');
  x.fake.reply = () => 410;
  const gone = { type: 'push-register-result', ok: false, error: 'gone', token: d.token };
  await x.register(d, { test: true });
  await until(() => timers.pending.length === 1);
  x.approvals(question('q1'));
  await until(() => x.s.app.store.pushTokens(1, 'web').length === 0);
  await timers.fire();
  assert.deepEqual(await x.viewer.next('push-register-result'), gone);

  const e = device('b');
  await x.register(e, { test: true });
  await until(() => timers.pending.length === 1);
  x.viewer.close();
  const again = await connect(x.s.wsUrl, auth('viewer', x.viewerToken));
  await again.next('auth-ok');
  assert.equal((await x.register(e, {}, again)).ok, true);
  await timers.fire();
  assert.deepEqual(await again.next('push-register-result'), { ...gone, token: e.token });
});

test('删失效订阅时数据库出错：不当成要重推，下次推到它再删', async (t) => {
  const timers = manualTimers();
  const x = await setup(t, { timers });
  await x.register(device('a'));
  x.fake.reply = () => 410;
  const { store } = x.s.app;
  const real = store.deletePushTokens;
  store.deletePushTokens = () => { throw new Error('database is locked'); };
  x.approvals(question('q1'));
  await until(() => x.logs.some((l) => l.includes('database is locked')));
  assert.equal(timers.pending.length, 0);
  store.deletePushTokens = real;
  x.approvals(question('q1'), question('q2'));
  await until(() => store.pushTokens(1, 'web').length === 0);
});

test('确认通知每个账号每小时最多 20 条，不占审批的条数', async (t) => {
  const x = await setup(t, { web: { maxPerHour: 1 } });
  const d = device('a');
  for (let i = 0; i < 22; i++) assert.equal((await x.register(d, { test: true })).ok, true);
  await until(() => x.fake.requests.length === 20);
  await pause();
  assert.equal(x.fake.requests.length, 20);
  x.approvals(question('q1'));
  await until(() => x.fake.requests.length === 21);
  const viewerB = await connect(x.s.wsUrl, auth('viewer', await x.s.register('b@example.com', 'password-123', { deviceId: 'phone-b' })));
  await viewerB.next('auth-ok');
  await x.register(device('b'), { test: true }, viewerB);
  await until(() => x.fake.requests.length === 22);
});

test('登记时拒收：别的平台、地址不是推送服务的；服务器关掉网页推送时不带公钥', async (t) => {
  const x = await setup(t);
  const send = async (msg) => {
    x.viewer.send(JSON.stringify({ type: 'push-register', ...msg }));
    return (await x.viewer.next('push-register-result')).error;
  };
  assert.equal(await send({ platform: 'web', token: device('a', 'https://127.0.0.1/').token, test: true }), 'bad-token');
  assert.equal(await send({ platform: 'web', token: 'abc' }), 'bad-token');
  assert.equal(await send({ platform: 'ios', token: device('a').token }), 'bad-platform');
  assert.equal(await send({ platform: 'harmony', token: 'abc' }), 'push-not-configured');
  assert.equal(x.fake.requests.length, 0);

  const off = await setup(t, { web: { enabled: false } });
  assert.ok(!('webPushKey' in off.hello));
  assert.equal((await off.register(device('a'))).error, 'push-not-configured');
});

test('公钥存在数据库里，服务器重启后不变；两种推送的设备各算各的 10 台', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-webpush-'));
  const file = path.join(dir, 'x.db');
  const a = new Store(file);
  const key = a.serverKey('vapid', () => 'k1', 1);
  a.close();
  const b = new Store(file);
  t.after(() => {
    b.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  assert.equal(key, 'k1');
  assert.equal(b.serverKey('vapid', () => 'k2', 2), 'k1');

  const userId = b.createUser('a@example.com', 'x', 1);
  const { id: authTokenId } = b.issueToken({ tokenHash: 'h', userId, kind: 'viewer', deviceId: 'd', deviceName: '手机', now: 1, expiresAt: 9e15 });
  const put = (platform, token, now) => b.putPushToken({ token, platform, userId, authTokenId, now, maxPerUser: 2 });
  put('harmony', 'h1', 1);
  for (const [i, x] of ['w1', 'w2', 'w3'].entries()) put('web', x, i + 2);
  assert.deepEqual(b.pushTokens(userId, 'harmony'), ['h1']);
  assert.deepEqual(b.pushTokens(userId, 'web'), ['w3', 'w2']);

  // 换订阅：删的是自己的旧订阅，不会因为一时多出一个就挤掉别的设备
  const { id: phone2 } = b.issueToken({ tokenHash: 'h2', userId, kind: 'viewer', deviceId: 'd2', deviceName: '另一台', now: 1, expiresAt: 9e15 });
  const replace = (token, login, now) => b.putPushToken({ token, platform: 'web', userId, authTokenId: login, now, maxPerUser: 2, onePerLogin: true });
  replace('p1', phone2, 10);
  replace('x1', authTokenId, 11);
  replace('x2', authTokenId, 12);
  assert.deepEqual(b.pushTokens(userId, 'web'), ['x2', 'p1']);
  assert.deepEqual(b.pushTokens(userId, 'harmony'), ['h1']);
});

test('服务器重启后发给网页的公钥不变，原来的订阅还能用', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-webpush-'));
  const one = await startServer({ dataDir });
  const token = await one.register('a@example.com');
  const publicKey = async (s) => (await (await connect(s.wsUrl, auth('viewer', token))).next('auth-ok', 20000)).webPushKey;
  const key = await publicKey(one);
  await one.close();
  const two = await startServer({ dataDir });
  t.after(async () => {
    await two.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  assert.equal(await publicKey(two), key);
});

test('旧版的数据库直接能用：补上放密钥的表，登录、令牌、推送记录都在', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-webpush-'));
  const file = path.join(dir, 'x.db');
  const a = new Store(file);
  const userId = a.createUser('a@example.com', 'x', 1);
  const { id: authTokenId } = a.issueToken({ tokenHash: 'h', userId, kind: 'viewer', deviceId: 'd', deviceName: '手机', now: 1, expiresAt: 9e15 });
  a.putPushToken({ token: 'h1', platform: 'harmony', userId, authTokenId, now: 1, maxPerUser: 10 });
  a.markNotifiedBatch(userId, 'pc-a', ['q1'], 1, 100);
  a.db.exec('DROP TABLE server_keys'); // 旧版只差这张表
  a.close();
  const b = new Store(file);
  t.after(() => {
    b.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  assert.equal(b.serverKey('vapid', () => 'k1', 2), 'k1');
  assert.ok(b.findToken('h'));
  assert.deepEqual(b.pushTokens(userId, 'harmony'), ['h1']);
  assert.deepEqual(b.markNotifiedBatch(userId, 'pc-a', ['q1', 'q2'], 2, 100), ['q2']);
});

test('配置：默认就开；联系地址、秒数写错时启动不了', () => {
  const web = (v) => normalizeConfig({ port: 1, dataDir: ':memory:', mail: { mode: 'memory' }, ...(v === undefined ? {} : { push: { web: v } }) }, __dirname).push.web;
  assert.deepEqual([web(undefined).alertDelaySec, web({}).showDetail, web({}).ttl], [60, true, 86400]);
  assert.match(web({}).subject, /^https:\/\//);
  assert.equal(web({ enabled: false }), null);
  assert.equal(web(false), null);
  assert.equal(normalizeConfig({ port: 1, dataDir: ':memory:', mail: { mode: 'memory' }, push: false }, __dirname).push.web, null);
  assert.equal(web({ subject: 'mailto:me@example.com' }).subject, 'mailto:me@example.com');
  for (const bad of [{ subject: 'me@example.com' }, { subject: 'mailto: me@example.com' }, { ttl: 0 }, { alertDelaySec: -1 }, { alertDelaySec: 601 }]) {
    assert.throws(() => web(bad), /push\.web\./, JSON.stringify(bad));
  }
  for (const bad of ['off', true, 0, []]) assert.throws(() => web(bad), /push\.web 要写成/, JSON.stringify(bad));
  const example = JSON.parse(fs.readFileSync(path.join(__dirname, '../config.example.json'), 'utf8'));
  assert.ok(web(example.push.web), '示例照抄也能用');
});

test('后台脚本取得到、类型对，浏览器每次都来问有没有新的', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const res = await fetch(`${s.base}/sw.js`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /javascript/);
  assert.equal(res.headers.get('cache-control'), 'no-cache');
});

/** 在假的 service worker 环境里跑 web/sw.js */
function worker({ pages = [] } = {}) {
  const on = {};
  const shown = [];
  const opened = [];
  const self = {
    addEventListener: (name, fn) => { on[name] = fn; },
    registration: { scope: 'https://rc.example.com/', showNotification: async (title, opts) => { shown.push({ title, ...opts }); } },
    clients: { matchAll: async () => pages, openWindow: async (url) => { opened.push(url); } },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../../web/sw.js'), 'utf8'), { self });
  const fire = async (name, e) => {
    const waits = [];
    on[name]({ ...e, waitUntil: (p) => waits.push(p) });
    if (name === 'push') assert.equal(shown.length, 1, '弹之前不等别的事');
    assert.equal(waits.length, 1, '要交给 waitUntil');
    await waits[0];
  };
  return { shown, opened, push: (json) => fire('push', { data: json === undefined ? null : { json: () => JSON.parse(json) } }), click: async (data) => {
    let closed = false;
    await fire('notificationclick', { notification: { data, close() { closed = true; } } });
    assert.ok(closed, '点了就从通知栏收掉');
  } };
}

test('后台脚本：每次推送都弹一条通知，内容读不出来也弹（不弹的话苹果会取消订阅）', async () => {
  for (const json of [undefined, '', '{', 'null', '1', '"x"', '[]', '{}', '{"title":1,"body":{},"approvalId":[]}']) {
    const w = worker();
    await w.push(json);
    assert.deepEqual(w.shown.map((n) => [n.title, n.body, n.data.approvalId]), [['RemoteClaude', '有新消息，打开查看', '']], String(json));
  }
  const w = worker({ pages: [{ url: 'https://rc.example.com/', visibilityState: 'visible' }] });
  await w.push(JSON.stringify({ approvalId: 'q1', title: '标题', body: '正文' }));
  assert.deepEqual(w.shown.map((n) => [n.title, n.body, n.tag, n.data.approvalId]), [['标题', '正文', 'q1', 'q1']], '网页正开着也弹');
});

test('点通知：网页开着就告诉它是哪一条，没开着、翻不到前台时带着编号打开', async () => {
  const page = (over = {}) => ({ url: 'https://rc.example.com/', visibilityState: 'hidden', got: [], postMessage(m) { this.got.push({ ...m }); }, async focus() {}, ...over });
  const [hidden, visible] = [page(), page({ visibilityState: 'visible' })];
  const open = worker({ pages: [hidden, visible] });
  await open.click({ approvalId: 'q1' });
  assert.deepEqual([hidden.got, visible.got, open.opened], [[], [{ type: 'open-approval', approvalId: 'q1' }], []]);

  const closed = worker();
  await closed.click({ approvalId: 'a&b' });
  await closed.click({ approvalId: '' });
  await closed.click(null);
  assert.deepEqual(closed.opened, ['https://rc.example.com/?approval=a%26b', 'https://rc.example.com/', 'https://rc.example.com/']);

  const stuck = worker({ pages: [page({ focus: async () => { throw new Error('InvalidAccessError'); } }), page({ url: 'https://rc.example.com.evil/' })] });
  await stuck.click({ approvalId: 'q2' });
  assert.deepEqual(stuck.opened, ['https://rc.example.com/?approval=q2']);
});

/** 在假的浏览器环境里跑 web/push.js。requests 是给 subscribe 的参数 */
function browser() {
  const b = { sub: null, answer: 'granted', fail: false, stuck: false, requests: [], closed: 0, waits: [] };
  const slow = (fn) => new Promise((r) => setTimeout(() => r(fn()), 5));
  const pushManager = {
    getSubscription: () => slow(() => b.sub),
    subscribe: async (opts) => {
      b.requests.push(opts);
      if (b.stuck) await new Promise(() => {});
      if (b.fail) throw new Error('AbortError');
      const key = [...opts.applicationServerKey];
      const mine = { options: { applicationServerKey: Uint8Array.from(key).buffer }, toJSON: () => ({ key }), unsubscribe: () => slow(() => { b.sub = null; }) };
      return slow(() => (b.sub = b.sub || mine));
    },
  };
  const reg = { pushManager, getNotifications: async () => [{ close: () => { b.closed++; } }] };
  const Notification = { permission: 'granted', requestPermission: () => (b.ignored ? new Promise(() => {}) : Promise.resolve(b.answer)) };
  const register = async (file) => { assert.ok(fs.existsSync(path.join(__dirname, '../../web', file)), file); return reg; };
  const navigator = { userAgent: '', serviceWorker: { register, ready: Promise.resolve(reg), getRegistration: async () => reg } };
  const window = { PushManager: 1, Notification };
  const setTimer = (fn, ms) => { const w = { fn, ms }; b.waits.push(w); return w; };
  const clearTimer = (w) => { b.waits = b.waits.filter((x) => x !== w); };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../../web/push.js'), 'utf8'), { window, navigator, Notification, atob, console: { warn() {} }, setTimeout: setTimer, clearTimeout: clearTimer });
  return Object.assign(b, { Notification }, window.RcWebPush);
}

test('网页开关通知：订阅和取消排着队来，最后一次说了算', async () => {
  const b = browser();
  const { enable, token, disable } = b;
  await enable('AQID');
  assert.ok(b.sub);
  await Promise.all([disable(), token('AQID')]);
  assert.ok(b.sub, '关了马上又打开');
  await Promise.all([token('AQID'), disable()]);
  assert.equal(b.sub, null, '打开了马上又关');
  await Promise.all([token('AQID'), disable(), token('AQID'), disable()]);
  assert.equal(b.sub, null);
});

test('网页开关通知：订不到、一直没结果时，下次还能再试；公钥换了重新订；没同意就不订', async () => {
  const b = browser();
  b.fail = true;
  await assert.rejects(b.enable('AQID'), /过一会儿再试/);
  assert.equal(await b.token('AQID'), '');
  b.fail = false;
  b.stuck = true;
  const hang = assert.rejects(b.enable('AQID'), /过一会儿再试/);
  await until(() => b.requests.length === 3);
  assert.deepEqual(b.waits.map((w) => w.ms), [60000]);
  b.waits[0].fn();
  await hang;
  b.stuck = false;
  b.ignored = true;
  const asking = assert.rejects(b.enable('AQID'), /没有同意发通知/);
  b.waits[0].fn();
  await asking;
  b.ignored = false;
  assert.equal(await b.enable('-_8D'), '{"key":[251,255,3]}');
  assert.ok(b.requests.every((r) => r.userVisibleOnly === true));
  assert.equal(await b.token('-_8D'), '{"key":[251,255,3]}');
  assert.equal(b.requests.length, 4, '公钥没换，沿用原来的');
  assert.equal(await b.token('AQID'), '{"key":[1,2,3]}', '公钥换了');
  await b.clear();
  assert.equal(b.closed, 1);
  assert.equal(await b.disable(), '{"key":[1,2,3]}', '说出退掉的是哪个，好告诉服务器');
  assert.equal(await b.disable(), '');
  b.answer = b.Notification.permission = 'denied';
  await assert.rejects(b.enable('AQID'), /通知被禁止了/);
  assert.equal(await b.token('AQID'), '');
  assert.equal(b.sub, null);
  assert.equal(b.waits.length, 0, '用完的定时器都清掉');
});
