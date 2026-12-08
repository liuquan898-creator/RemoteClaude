'use strict';
/** 群组管理的一次性票据（docs/03 第 1.8 节）和 auth-ok 里的 agentGroup（第 2.1 节） */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { normalizeConfig } = require('../lib/config');
const { startServer, connect, auth } = require('./helpers');

const SECRET = crypto.randomBytes(32).toString('hex');
const AG = { url: 'https://ag.example.com/', secret: SECRET };
const TICKET_RE = /^[A-Za-z0-9_-]{20,200}$/;

/**
 * 起一个开通了群组管理的服务器，带可以拨的时钟和收集起来的日志。
 * 时钟只管票据（和信令的限流）；登录令牌的有效期按真实时间，30 天内不会过期。
 */
async function start(overrides = {}) {
  const clock = { t: Date.now() };
  const logs = [];
  const s = await startServer({ agentGroup: AG, ...overrides }, { now: () => clock.t, log: (...a) => logs.push(a.join(' ')) });
  /** 领票据：token 是登录令牌 */
  s.issue = (token, body = { audience: 'agentgroup' }, opts = {}) => s.post('/api/auth/ticket', body, { token, ...opts });
  /** 兑换：secret 是共享密钥 */
  s.redeem = (ticket, { secret = SECRET, audience = 'agentgroup', ip } = {}) =>
    s.post('/api/auth/ticket/redeem', { ticket, audience }, { token: secret, ...(ip ? { ip } : {}) });
  s.clock = clock;
  s.logs = logs;
  return s;
}

test('领票据、兑换一次成功，第二次失败', async (t) => {
  const s = await start();
  t.after(() => s.close());
  const token = await s.register('alice@example.com');

  const res = await fetch(`${s.base}/api/auth/ticket`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ audience: 'agentgroup' }),
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const got = await res.json();
  assert.deepEqual(Object.keys(got).sort(), ['expiresIn', 'ticket', 'url']);
  assert.match(got.ticket, TICKET_RE, '票据的字符和长度要合 Hub 的校验');
  assert.equal(got.ticket.length, 43, '32 字节随机数的 base64url');
  assert.equal(got.url, 'https://ag.example.com', '去掉末尾的 /');
  assert.equal(got.expiresIn, 60);

  const first = await s.redeem(got.ticket);
  assert.equal(first.status, 200);
  assert.deepEqual(first.body, { email: 'alice@example.com' });

  const second = await s.redeem(got.ticket);
  assert.equal(second.status, 404);
  assert.equal(second.body.error, 'bad-ticket');

  // 两张票据互不影响；同一账号可以领多张
  const a = await s.issue(token);
  const b = await s.issue(token);
  assert.notEqual(a.body.ticket, b.body.ticket);
  assert.equal((await s.redeem(b.body.ticket)).status, 200);
  assert.equal((await s.redeem(a.body.ticket)).status, 200);
});

test('票据存的是邮箱的规范写法，内存里不存原文', async (t) => {
  const s = await start();
  t.after(() => s.close());
  await s.register('bob@example.com');
  const login = await s.login(' BOB@Example.com ', 'password-123', 'viewer', 'phone-2', '手机');
  assert.equal(login.status, 200);
  const { ticket } = (await s.issue(login.body.token)).body;
  for (const [k, v] of s.app.tickets.pending) {
    assert.notEqual(k, ticket);
    assert.ok(!JSON.stringify(v).includes(ticket));
  }
  assert.deepEqual((await s.redeem(ticket)).body, { email: 'bob@example.com' });
});

test('领票据：令牌无效、电脑的令牌、audience 不对', async (t) => {
  const s = await start();
  t.after(() => s.close());
  const viewer = await s.register('carol@example.com');
  const host = await s.login('carol@example.com', 'password-123', 'host', 'pc-1', 'PC');
  assert.equal(host.status, 200);

  for (const token of [undefined, 'not-a-token', crypto.randomBytes(32).toString('base64url'), host.body.token]) {
    const r = await s.issue(token);
    assert.equal(r.status, 401, `令牌 ${token ? token.slice(0, 4) : '(没带)'}… 应被拒`);
    assert.equal(r.body.error, 'unauthorized');
  }

  for (const body of [{}, { audience: 'other' }, { audience: 'AgentGroup' }, { audience: ['agentgroup'] }]) {
    const r = await s.issue(viewer, body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.equal(r.body.error, 'bad-request');
  }
  assert.equal(s.app.tickets.pending.size, 0, '被拒的请求没有发出票据');

  // 退出登录后令牌不能再领
  await s.post('/api/auth/logout', {}, { token: viewer });
  assert.equal((await s.issue(viewer)).status, 401);
});

test('领票据：同一账号每分钟 10 张，别的账号不受影响', async (t) => {
  const s = await start();
  t.after(() => s.close());
  const a = await s.register('dan@example.com');
  const b = await s.register('erin@example.com');
  for (let i = 0; i < 10; i++) assert.equal((await s.issue(a)).status, 200, `第 ${i + 1} 张`);
  const limited = await s.issue(a);
  assert.equal(limited.status, 429);
  assert.equal(limited.body.error, 'too-many');
  assert.ok(limited.body.retryAfter > 0 && limited.body.retryAfter <= 60);
  assert.equal((await s.issue(b)).status, 200, '别的账号照常');

  // 同一账号换一台手机登录也算在一起
  const other = await s.login('dan@example.com', 'password-123', 'viewer', 'tablet', '平板');
  assert.equal((await s.issue(other.body.token)).status, 429);

  s.clock.t += 61 * 1000;
  assert.equal((await s.issue(a)).status, 200, '一分钟后又能领');
});

test('领票据：没用掉的票据总数有上限，过期的不算', async (t) => {
  const s = await start({ limits: { ticketMaxPending: 3 } });
  t.after(() => s.close());
  const token = await s.register('fay@example.com');
  for (let i = 0; i < 3; i++) assert.equal((await s.issue(token)).status, 200);
  const full = await s.issue(token);
  assert.equal(full.status, 429);
  assert.equal(full.body.error, 'too-many');

  s.clock.t += 61 * 1000;
  const after = await s.issue(token);
  assert.equal(after.status, 200, '过期的清掉后又能领');
  assert.equal(s.app.tickets.pending.size, 1);
});

test('兑换：过期、audience 不对、格式不对、不存在，回应完全一样', async (t) => {
  const s = await start();
  t.after(() => s.close());
  const token = await s.register('gus@example.com');

  const expired = (await s.issue(token)).body.ticket;
  s.clock.t += 59 * 1000;
  const fresh = (await s.issue(token)).body.ticket;
  s.clock.t += 1001; // expired 领了 60.001 秒，fresh 才 1 秒
  const wrongAudience = (await s.issue(token)).body.ticket;

  const answers = [
    await s.redeem(expired),
    await s.redeem(wrongAudience, { audience: 'other' }),
    await s.redeem(crypto.randomBytes(32).toString('base64url')),
    await s.redeem('short'),
    await s.redeem('含有中文的票据含有中文的票据含有中文的票据含有中文的票据'),
    await s.redeem(123),
    await s.post('/api/auth/ticket/redeem', { audience: 'agentgroup' }, { token: SECRET }),
  ];
  for (const r of answers) {
    assert.equal(r.status, 404);
    assert.deepEqual(r.body, answers[0].body);
  }
  assert.equal(answers[0].body.error, 'bad-ticket');

  assert.equal((await s.redeem(wrongAudience)).status, 404, 'audience 不对的那次已经把它作废了');
  assert.equal((await s.redeem(fresh)).status, 200, '没到 60 秒的照常能用');
});

test('兑换：密钥不对 401，同一 IP 错满 10 次锁定，别的 IP 不受影响', async (t) => {
  const s = await start();
  t.after(() => s.close());
  const token = await s.register('hal@example.com');
  const { ticket } = (await s.issue(token)).body;

  const wrongs = [undefined, '', SECRET.slice(0, -1), SECRET + 'x', SECRET.toUpperCase() === SECRET ? 'x'.repeat(64) : SECRET.toUpperCase()];
  for (const secret of wrongs) {
    const r = await s.post('/api/auth/ticket/redeem', { ticket, audience: 'agentgroup' }, { ip: '198.51.100.7', ...(secret === undefined ? {} : { token: secret }) });
    assert.equal(r.status, 401);
    assert.equal(r.body.error, 'unauthorized');
  }
  for (let i = wrongs.length; i < 10; i++) {
    assert.equal((await s.redeem(ticket, { secret: 'wrong-secret', ip: '198.51.100.7' })).status, 401);
  }
  const locked = await s.redeem(ticket, { ip: '198.51.100.7' });
  assert.equal(locked.status, 429, '锁定后密钥对了也要等');
  assert.equal(locked.body.error, 'too-many');
  assert.ok(locked.body.retryAfter > 0);

  const ok = await s.redeem(ticket, { ip: '198.51.100.8' });
  assert.equal(ok.status, 200, '别的 IP 照常，票据没有因为前面的错误请求被作废');
  assert.deepEqual(ok.body, { email: 'hal@example.com' });

  s.clock.t += 15 * 60 * 1000 + 1000;
  assert.equal((await s.redeem('x'.repeat(43), { ip: '198.51.100.7' })).status, 404, '窗口过了解除锁定');
});

test('没开通：两个接口和不存在的接口一模一样，auth-ok 不带 agentGroup', async (t) => {
  for (const agentGroup of [undefined, { enabled: false, url: 'not a url', secret: 'short' }]) {
    const s = await startServer(agentGroup ? { agentGroup } : {});
    t.after(() => s.close());
    const token = await s.register('ivy@example.com');
    assert.equal(s.app.tickets.enabled, false);

    const nope = await s.post('/api/nope', {});
    for (const path of ['/api/auth/ticket', '/api/auth/ticket/redeem']) {
      const r = await s.post(path, { audience: 'agentgroup', ticket: 'x'.repeat(43) }, { token });
      assert.equal(r.status, 404);
      assert.deepEqual(r.body, nope.body);
      assert.equal((await fetch(s.base + path)).status, 404, 'GET 也是 404（不是 405）');
    }

    const viewer = await connect(s.wsUrl, auth('viewer', token));
    const ok = await viewer.next('auth-ok');
    assert.ok(!('agentGroup' in ok), JSON.stringify(ok));
    viewer.close();
    await viewer.closed;
  }
});

test('开通了：控制端的 auth-ok 带 agentGroup: true，电脑的不带', async (t) => {
  const s = await start();
  t.after(() => s.close());
  const viewerToken = await s.register('jo@example.com');
  const host = await s.login('jo@example.com', 'password-123', 'host', 'pc-1', 'PC');

  const viewer = await connect(s.wsUrl, auth('viewer', viewerToken));
  const ok = await viewer.next('auth-ok');
  assert.equal(ok.agentGroup, true);
  assert.equal(ok.role, 'viewer');
  assert.equal(ok.email, 'jo@example.com', '原有字段照旧');

  const pc = await connect(s.wsUrl, auth('host', host.body.token));
  const hostOk = await pc.next('auth-ok');
  assert.ok(!('agentGroup' in hostOk));
  // 电脑先断开，等控制端收到新的电脑列表（服务器处理完了）再断控制端，免得关服务器时还在查数据库
  pc.close();
  assert.equal((await viewer.next((m) => m.type === 'hosts' && !m.hosts[0].online)).hosts[0].id, 'pc-1');
  viewer.close();
  await viewer.closed;
});

test('日志里没有票据、共享密钥和登录令牌', async (t) => {
  const s = await start();
  t.after(() => s.close());
  const token = await s.register('kim@example.com');
  const { ticket } = (await s.issue(token)).body;
  await s.redeem(ticket, { secret: 'wrong-secret-wrong-secret-wrong-secret' });
  await s.redeem(ticket, { audience: 'other' });
  const t2 = (await s.issue(token)).body.ticket;
  await s.redeem(t2);
  await s.redeem(t2);
  await s.issue('bogus-token');

  const all = s.logs.join('\n');
  assert.ok(all.includes('kim@example.com'), '日志里记了谁领、谁兑换（只记邮箱）');
  for (const secret of [ticket, t2, SECRET, token]) assert.ok(!all.includes(secret), '日志里出现了不该出现的东西');
});

test('配置校验', () => {
  const cfg = (agentGroup) => normalizeConfig({ agentGroup }, __dirname).agentGroup;
  assert.equal(cfg(undefined), null, '不配置就是没开通');
  assert.equal(cfg(null), null);
  assert.equal(cfg({ enabled: false }), null, 'enabled 为 false 时不校验别的');
  assert.deepEqual(cfg({ url: 'https://ag.example.com', secret: SECRET }), { url: 'https://ag.example.com', secret: SECRET });
  assert.equal(cfg({ url: ' https://AG.Example.com/console/ ', secret: SECRET }).url, 'https://ag.example.com/console', '去掉末尾的 /');
  assert.equal(cfg({ url: 'https://ag.example.com:8443//', secret: SECRET }).url, 'https://ag.example.com:8443');
  assert.equal(cfg({ url: 'http://localhost:5173', secret: SECRET }).url, 'http://localhost:5173', '本机调试可以是 http://localhost');
  assert.equal(cfg({ url: 'http://127.0.0.1:8790/', secret: SECRET }).url, 'http://127.0.0.1:8790');

  const bad = [
    [[], /agentGroup/],
    ['https://ag.example.com', /agentGroup/],
    [{ secret: SECRET }, /agentGroup\.url/],
    [{ url: 'ag.example.com', secret: SECRET }, /agentGroup\.url/],
    [{ url: 'http://ag.example.com', secret: SECRET }, /https/],
    [{ url: 'ftp://ag.example.com', secret: SECRET }, /https/],
    [{ url: 'https://ag.example.com/?a=1', secret: SECRET }, /\?/],
    [{ url: 'https://ag.example.com/#x', secret: SECRET }, /#/],
    [{ url: 'https://ag.example.com/#', secret: SECRET }, /#/],
    [{ url: 'https://u:p@ag.example.com', secret: SECRET }, /用户名/],
    [{ url: 'https://ag.example.com' }, /至少要 32/],
    [{ url: 'https://ag.example.com', secret: 'x'.repeat(31) }, /至少要 32/],
    [{ url: 'https://ag.example.com', secret: 'x'.repeat(513) }, /最多 512/],
    [{ url: 'https://ag.example.com', secret: 'x'.repeat(31) + ' ' }, /ASCII/],
    [{ url: 'https://ag.example.com', secret: '密'.repeat(40) }, /ASCII/],
  ];
  for (const [value, re] of bad) {
    assert.throws(() => cfg(value), (err) => {
      assert.match(err.message, re, JSON.stringify(value));
      assert.ok(!err.message.includes(SECRET), '报错里不带密钥');
      return true;
    });
  }
  assert.ok(cfg({ url: 'https://ag.example.com', secret: 'x'.repeat(32) }), '正好 32 个字符可以');
});
