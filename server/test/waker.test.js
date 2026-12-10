'use strict';
/** 开机器（docs/14、协议文档 2.12）：配对、电脑报网卡地址、开机指令经开机器发出、移除和作废 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, connect, auth } = require('./helpers');
const { normalizeMacs, normalizeCode } = require('../lib/wakers');

const MAC = 'aa:bb:cc:dd:ee:01';

const pairMsg = (code, deviceId = 'esp32-aabbcc', deviceName = '客厅开机器') =>
  ({ type: 'pair', code, deviceId, deviceName, proto: 2, client: 'esp32-waker/test' });

/** 注册一个账号，再让一台电脑登录，返回两个令牌 */
async function account(s, email = 'a@example.com', hostId = 'pc-1') {
  const viewerToken = await s.register(email, 'password-123', { deviceId: `phone-${hostId}` });
  const host = await s.login(email, 'password-123', 'host', hostId, '书房电脑');
  assert.equal(host.status, 200);
  return { viewerToken, hostToken: host.body.token };
}

async function viewerOf(s, token) {
  const v = await connect(s.wsUrl, auth('viewer', token));
  const ok = await v.next('auth-ok');
  return { v, ok };
}

/** 控制端要一个配对码 */
async function getCode(viewer) {
  viewer.send(JSON.stringify({ type: 'waker-code' }));
  const m = await viewer.next('waker-code');
  assert.equal(m.ok, true, JSON.stringify(m));
  return m.code;
}

/** 用配对码配一台开机器，返回连接和令牌 */
async function pairWaker(s, viewer, deviceId = 'esp32-aabbcc') {
  const code = await getCode(viewer);
  const w = await connect(s.wsUrl, pairMsg(code, deviceId));
  const ok = await w.next('pair-ok');
  assert.equal((await w.next('auth-ok')).role, 'waker');
  return { w, token: ok.token, ok };
}

test('配对开机器：配对码换令牌、只能用一次，控制端看得到它在不在线', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const { viewerToken } = await account(s);
  const { v, ok } = await viewerOf(s, viewerToken);
  assert.deepEqual(ok.wakers, [], '还没有开机器时 auth-ok 里是空列表');

  const code = await getCode(v);
  assert.match(code, /^[A-HJ-KM-NP-Z2-9]{4}-[A-HJ-KM-NP-Z2-9]{4}$/);

  // 开机器上手输的码：小写、空格代替横线也认
  const w = await connect(s.wsUrl, pairMsg(code.toLowerCase().replace('-', ' ')));
  const paired = await w.next('pair-ok');
  assert.equal(typeof paired.token, 'string');
  assert.equal(paired.wakerId, 'esp32-aabbcc');
  assert.equal(paired.name, '客厅开机器');
  assert.deepEqual(await w.next('auth-ok'), { type: 'auth-ok', role: 'waker', wakerId: 'esp32-aabbcc', name: '客厅开机器' });
  assert.deepEqual((await v.next('wakers')).wakers, [{ id: 'esp32-aabbcc', name: '客厅开机器', online: true }]);

  // 同一个码不能再用
  const again = await connect(s.wsUrl, pairMsg(code, 'esp32-other'));
  assert.equal((await again.next('pair-fail')).reason, 'bad-code');
  assert.equal(await again.closed, 4003);

  w.close();
  assert.deepEqual((await v.next('wakers')).wakers, [{ id: 'esp32-aabbcc', name: '客厅开机器', online: false }]);

  // 之后用令牌连
  const w2 = await connect(s.wsUrl, auth('waker', paired.token));
  assert.equal((await w2.next('auth-ok')).wakerId, 'esp32-aabbcc');
  assert.equal((await v.next('wakers')).wakers[0].online, true);

  // 令牌各管各的角色
  const asViewer = await connect(s.wsUrl, auth('viewer', paired.token));
  assert.equal((await asViewer.next('auth-fail')).reason, 'bad-token');
  const asWaker = await connect(s.wsUrl, auth('waker', viewerToken));
  assert.equal((await asWaker.next('auth-fail')).reason, 'bad-token');
  const bad = await connect(s.wsUrl, pairMsg('ABCD-EFGH'));
  assert.equal((await bad.next('pair-fail')).reason, 'bad-code');
  const badId = await connect(s.wsUrl, pairMsg(await getCode(v), '中文不行'));
  assert.equal((await badId.next('pair-fail')).reason, 'bad-request');

  w2.close();
  v.close();
});

test('电脑报网卡地址，开机指令经开机器发出，回执交给控制端', async (t) => {
  const s = await startServer({}, { wakeTimeoutMs: 300 });
  t.after(() => s.close());
  const { viewerToken, hostToken } = await account(s);

  const host = await connect(s.wsUrl, auth('host', hostToken));
  await host.next('auth-ok');
  // 大写、横线、重复的、组播的、格式不对的：只留下一个
  host.send(JSON.stringify({ type: 'wake-info', macs: ['AA-BB-CC-DD-EE-01', MAC, '01:00:5e:00:00:01', 'nope', 7] }));

  const { v, ok } = await viewerOf(s, viewerToken);
  assert.deepEqual(ok.hosts, [{ id: 'pc-1', name: '书房电脑', online: true }], '没有开机器时不带 wake，格式和以前一样');
  assert.deepEqual(s.app.store.getHostMacs(1, 'pc-1'), [MAC]);
  assert.equal((await host.next('viewer-join')).id, ok.id);
  await host.none('wake-info');

  const { w } = await pairWaker(s, v);
  await host.none('viewer-join', 200); // 开机器不是控制端，电脑不知道它
  assert.deepEqual((await v.next('hosts')).hosts, [{ id: 'pc-1', name: '书房电脑', online: true, wake: true }]);

  v.send(JSON.stringify({ type: 'wake', host: 'pc-1', req: 'w0' }));
  assert.deepEqual(await v.next('wake-result'), { type: 'wake-result', host: 'pc-1', req: 'w0', ok: false, code: 'online' });
  await w.none('wake');

  host.close();
  assert.deepEqual((await v.next('hosts')).hosts, [{ id: 'pc-1', name: '书房电脑', online: false, wake: true }]);

  // 开机器回"发出去了"
  v.send(JSON.stringify({ type: 'wake', host: 'pc-1', req: 'w1' }));
  const cmd = await w.next('wake');
  assert.deepEqual(cmd, { type: 'wake', req: cmd.req, host: 'pc-1', macs: [MAC] });
  w.send(JSON.stringify({ type: 'wake-result', req: cmd.req, ok: true }));
  assert.deepEqual(await v.next('wake-result'), { type: 'wake-result', host: 'pc-1', req: 'w1', ok: true, waker: 'esp32-aabbcc' });

  // 回执只认一次
  w.send(JSON.stringify({ type: 'wake-result', req: cmd.req, ok: true }));
  await v.none('wake-result');

  // 开机器说没发出去
  v.send(JSON.stringify({ type: 'wake', host: 'pc-1', req: 'w2' }));
  const cmd2 = await w.next('wake');
  w.send(JSON.stringify({ type: 'wake-result', req: cmd2.req, ok: false, code: 'no-wifi' }));
  assert.deepEqual(await v.next('wake-result'), { type: 'wake-result', host: 'pc-1', req: 'w2', ok: false, code: 'send-failed' });

  // 开机器不回
  v.send(JSON.stringify({ type: 'wake', host: 'pc-1', req: 'w3' }));
  await w.next('wake');
  assert.equal((await v.next('wake-result', 2000)).code, 'timeout');

  // 开机器下线：电脑不能开机了
  w.close();
  assert.deepEqual((await v.next('hosts')).hosts, [{ id: 'pc-1', name: '书房电脑', online: false }]);
  v.send(JSON.stringify({ type: 'wake', host: 'pc-1', req: 'w4' }));
  assert.equal((await v.next('wake-result')).code, 'no-waker');
  v.close();
});

test('开机的拒绝：别的账号的电脑、没报过网卡地址；各方只认自己该发的消息', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const a = await account(s, 'a@example.com', 'pc-a');
  const b = await account(s, 'b@example.com', 'pc-b');

  const hostB = await connect(s.wsUrl, auth('host', b.hostToken));
  await hostB.next('auth-ok');
  hostB.send(JSON.stringify({ type: 'wake-info', macs: [MAC] }));

  const { v } = await viewerOf(s, a.viewerToken);
  const { w } = await pairWaker(s, v);

  v.send(JSON.stringify({ type: 'wake', host: 'pc-b', req: 'x' }));
  assert.equal((await v.next('wake-result')).code, 'no-host', '别的账号的电脑当作没有');
  v.send(JSON.stringify({ type: 'wake', host: 'pc-a' }));
  assert.deepEqual(await v.next('wake-result'), { type: 'wake-result', host: 'pc-a', ok: false, code: 'no-mac' });
  await w.none('wake');

  // 控制端发 wake-info 不算数；开机器发别的消息不转发给电脑
  v.send(JSON.stringify({ type: 'wake-info', macs: ['aa:bb:cc:dd:ee:02'] }));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(s.app.store.getHostMacs(1, 'pc-a'), null);
  const hostA = await connect(s.wsUrl, auth('host', a.hostToken));
  await hostA.next('auth-ok');
  w.send(JSON.stringify({ type: 'list', host: 'pc-a' }));
  w.send(JSON.stringify({ type: 'windows', to: 'x', list: [] }));
  await hostA.none('list');

  // 别的账号的控制端看不到这台开机器
  const { ok: okB } = await viewerOf(s, b.viewerToken);
  assert.deepEqual(okB.wakers, []);
  assert.deepEqual(okB.hosts, [{ id: 'pc-b', name: '书房电脑', online: true }], 'b 账号没有开机器，不带 wake');

  for (const c of [hostA, hostB, v, w]) c.close();
});

test('移除开机器、重新配对、重置密码都让旧令牌作废；电脑退出登录删掉网卡地址', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const { viewerToken } = await account(s);
  const { v } = await viewerOf(s, viewerToken);

  // 移除
  const first = await pairWaker(s, v, 'esp32-1');
  await v.next((m) => m.type === 'wakers' && m.wakers.length === 1);
  v.send(JSON.stringify({ type: 'waker-remove', id: 'esp32-1' }));
  assert.equal((await first.w.next('auth-fail')).reason, 'revoked');
  assert.equal(await first.w.closed, 4003);
  assert.deepEqual((await v.next('wakers')).wakers, []);
  const gone = await connect(s.wsUrl, auth('waker', first.token));
  assert.equal((await gone.next('auth-fail')).reason, 'bad-token');

  // 同一台重新配对：旧令牌作废、旧连接断开
  const a1 = await pairWaker(s, v, 'esp32-2');
  const a2 = await pairWaker(s, v, 'esp32-2');
  assert.equal((await a1.w.next('auth-fail')).reason, 'revoked');
  const stale = await connect(s.wsUrl, auth('waker', a1.token));
  assert.equal((await stale.next('auth-fail')).reason, 'bad-token');
  assert.deepEqual(s.app.auth.store.wakers(1, Date.now()).map((x) => x.id), ['esp32-2']);

  // 重置密码：开机器也下线，要重新配对
  await s.post('/api/auth/send-code', { email: 'a@example.com', purpose: 'reset' });
  const r = await s.post('/api/auth/reset-password', { email: 'a@example.com', code: s.lastCode('a@example.com'), password: 'password-456' });
  assert.equal(r.status, 200);
  assert.equal((await a2.w.next('auth-fail')).reason, 'revoked');
  const afterReset = await connect(s.wsUrl, auth('waker', a2.token));
  assert.equal((await afterReset.next('auth-fail')).reason, 'bad-token');

  // 电脑退出登录：网卡地址删掉
  const host = await s.login('a@example.com', 'password-456', 'host', 'pc-1', '书房电脑');
  const hc = await connect(s.wsUrl, auth('host', host.body.token));
  await hc.next('auth-ok');
  hc.send(JSON.stringify({ type: 'wake-info', macs: [MAC] }));
  await new Promise((res) => setTimeout(res, 100));
  assert.deepEqual(s.app.store.getHostMacs(1, 'pc-1'), [MAC]);
  assert.equal((await s.post('/api/auth/logout', {}, { token: host.body.token })).status, 200);
  assert.equal(s.app.store.getHostMacs(1, 'pc-1'), null);
  hc.close();
});

test('配对码错太多次按 IP 锁定', async (t) => {
  const s = await startServer({ limits: { wsAuthFailPerIp: 2 } });
  t.after(() => s.close());
  for (let i = 0; i < 2; i++) {
    const c = await connect(s.wsUrl, pairMsg('AAAA-AAAA'));
    assert.equal((await c.next('pair-fail')).reason, 'bad-code');
  }
  const c = await connect(s.wsUrl, pairMsg('AAAA-AAAA'));
  assert.equal((await c.next('pair-fail')).reason, 'locked');
});

test('网卡地址和配对码的格式', () => {
  assert.deepEqual(normalizeMacs(['AA-BB-CC-DD-EE-01', 'aa:bb:cc:dd:ee:01', ' 10:20:30:40:50:60 ']), [MAC, '10:20:30:40:50:60']);
  assert.equal(normalizeMacs(['00:00:00:00:00:00', 'ff:ff:ff:ff:ff:ff', '33:33:00:00:00:01']), null, '全 0、广播、组播都不要');
  assert.equal(normalizeMacs('aa:bb:cc:dd:ee:01'), null);
  assert.equal(normalizeMacs(Array.from({ length: 20 }, (_, i) => `02:00:00:00:00:${String(i).padStart(2, '0')}`)).length, 8);
  assert.equal(normalizeCode('abcd-efgh'), 'ABCDEFGH');
  assert.equal(normalizeCode('ABCD EFGH'), 'ABCDEFGH');
  assert.equal(normalizeCode('ABCD-EFG0'), '', '0 不在字母表里');
  assert.equal(normalizeCode('ABC'), '');
  assert.equal(normalizeCode(12345678), '');
});
