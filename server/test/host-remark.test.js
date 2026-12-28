'use strict';
/** 电脑的备注名（协议文档 2.13）：控制端改，服务器存，账号下所有控制端的电脑列表都换成备注名 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, connect, auth } = require('./helpers');

const REAL = 'MACdeMac-Studio.local';

/** 注册一个账号，再让一台电脑登录（不连上，离线的也能改），返回控制端令牌 */
async function account(s, email = 'a@example.com', hostId = 'pc-1', hostName = REAL) {
  const viewerToken = await s.register(email, 'password-123', { deviceId: `phone-${hostId}` });
  const host = await s.login(email, 'password-123', 'host', hostId, hostName);
  assert.equal(host.status, 200);
  return { viewerToken, hostToken: host.body.token };
}

async function viewerOf(s, token) {
  const v = await connect(s.wsUrl, auth('viewer', token));
  return { v, hosts: (await v.next('auth-ok')).hosts };
}

/** 改名并等回执 */
function rename(v, name, host = 'pc-1') {
  v.send(JSON.stringify({ type: 'host-rename', host, name }));
  return v.next('host-rename-result');
}

test('改备注名：账号下每个控制端都收到新列表，重新连上也是备注名，原名另带', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const { viewerToken } = await account(s);
  const phone = await s.login('a@example.com', 'password-123', 'viewer', 'phone-2', '手机');
  const { v, hosts } = await viewerOf(s, viewerToken);
  const { v: v2 } = await viewerOf(s, phone.body.token);
  assert.deepEqual(hosts, [{ id: 'pc-1', name: REAL, online: false }], '没有备注名时格式和原来一样');

  const named = [{ id: 'pc-1', name: '办公室 Mac', realName: REAL, online: false }];
  assert.deepEqual(await rename(v, '  办公室\u0007 Mac\n '), { type: 'host-rename-result', host: 'pc-1', ok: true, name: '办公室 Mac' });
  assert.deepEqual((await v.next('hosts')).hosts, named);
  assert.deepEqual((await v2.next('hosts')).hosts, named);
  assert.deepEqual((await viewerOf(s, viewerToken)).hosts, named);
});

test('清空、或者改成和原名一样，都恢复原名', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const { v } = await viewerOf(s, (await account(s)).viewerToken);
  for (const blank of ['', ' \t ', REAL]) {
    await rename(v, '书房');
    assert.equal((await v.next('hosts')).hosts[0].name, '书房');
    assert.deepEqual(await rename(v, blank), { type: 'host-rename-result', host: 'pc-1', ok: true, name: '' });
    assert.deepEqual((await v.next('hosts')).hosts, [{ id: 'pc-1', name: REAL, online: false }]);
  }
});

test('拒绝：别的账号的电脑、没有的电脑、太长或不是文字的名字；电脑自己发来的不认', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const a = await account(s);
  const b = await account(s, 'b@example.com', 'pc-2', 'B 的电脑');
  const { v } = await viewerOf(s, a.viewerToken);
  const fail = (code, host = 'pc-1') => ({ type: 'host-rename-result', host, ok: false, code });

  assert.deepEqual(await rename(v, '偷改', 'pc-2'), fail('no-host', 'pc-2'));
  assert.deepEqual(await rename(v, '没有', 'pc-9'), fail('no-host', 'pc-9'));
  assert.deepEqual(await rename(v, '长'.repeat(33)), fail('bad-name'));
  assert.deepEqual(await rename(v, 123), fail('bad-name'));
  assert.deepEqual(await rename(v, undefined), fail('bad-name'));
  await v.none('hosts', 100);
  assert.equal((await rename(v, '🖥'.repeat(32))).ok, true, '按字数算，一个表情算一个字');

  const host = await connect(s.wsUrl, auth('host', a.hostToken));
  await host.next('auth-ok');
  host.send(JSON.stringify({ type: 'host-rename', host: 'pc-1', name: '电脑自己改' }));
  await host.none('host-rename-result', 100);
  assert.deepEqual((await viewerOf(s, b.viewerToken)).hosts, [{ id: 'pc-2', name: 'B 的电脑', online: false }]);
});

test('两个账号登录过同一台电脑：备注名各记各的', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const a = await account(s);
  const b = await account(s, 'b@example.com');
  const { v } = await viewerOf(s, a.viewerToken);
  await rename(v, 'A 起的名字');
  assert.equal((await viewerOf(s, a.viewerToken)).hosts[0].name, 'A 起的名字');
  assert.equal((await viewerOf(s, b.viewerToken)).hosts[0].name, REAL);
});

test('电脑退出登录后再登录，备注名还在', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const { viewerToken, hostToken } = await account(s);
  const { v } = await viewerOf(s, viewerToken);
  await rename(v, '书房');
  await v.next('hosts');
  await s.post('/api/auth/logout', {}, { token: hostToken });
  assert.deepEqual((await v.next('hosts')).hosts, []);
  s.app.auth.cleanup();
  await s.login('a@example.com', 'password-123', 'host', 'pc-1', REAL);
  assert.equal((await viewerOf(s, viewerToken)).hosts[0].name, '书房');
});

test('改得太勤会被限制', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const { v } = await viewerOf(s, (await account(s)).viewerToken);
  for (let i = 0; i < 60; i++) assert.equal((await rename(v, `第 ${i} 次`)).ok, true);
  const r = await rename(v, '第 61 次');
  assert.equal(r.code, 'rate-limited');
  assert.ok(r.retryAfter > 0);
});
