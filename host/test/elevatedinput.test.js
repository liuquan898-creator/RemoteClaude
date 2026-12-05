'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createElevatedInput, encode, IDLE_CLOSE_MS, RETRY_AFTER_MS, MAX_INPUTS } = require('../elevatedinput');

const mouse = (dx, dy, flags, data = 0) => ({ type: 0, u: { mi: { dx, dy, mouseData: data, dwFlags: flags, time: 0, dwExtraInfo: 0x52434c44 } } });
const key = (vk, scan, flags) => ({ type: 1, u: { ki: { wVk: vk, wScan: scan, dwFlags: flags, time: 0, dwExtraInfo: 0x52434c44 } } });

/**
 * 假的管道：results 是 stream() 依次给的结果，'ok' 表示连上（返回一条记着写了什么的连接），其余原样返回。
 * 用完了就一直是最后一个。假时钟：定时器到点由 advance() 触发
 */
function make({ results = ['ok'], writeOk = () => true } = {}) {
  const env = { t: 0, streams: [], conns: [], logs: [], timers: [] };
  const pipe = {
    stream(line, timeoutMs) {
      env.streams.push({ line, timeoutMs });
      const r = results[Math.min(env.streams.length - 1, results.length - 1)];
      if (r !== 'ok') return Promise.resolve(r);
      const conn = { lines: [], closed: false };
      conn.write = (buf) => {
        if (!writeOk(conn)) return false;
        conn.lines.push(buf.toString('ascii'));
        return true;
      };
      conn.close = () => {
        conn.closed = true;
      };
      env.conns.push(conn);
      return Promise.resolve(conn);
    },
  };
  env.input = createElevatedInput({
    pipe,
    log: (m) => env.logs.push(m),
    now: () => env.t,
    setTimer: (fn, ms) => {
      const timer = { fn, at: env.t + ms, cleared: false };
      env.timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => {
      timer.cleared = true;
    },
  });
  env.advance = (ms) => {
    env.t += ms;
    for (const timer of env.timers.filter((x) => !x.cleared && x.at <= env.t)) {
      timer.cleared = true;
      timer.fn();
    }
  };
  return env;
}

test('encode：鼠标、键盘各写成一段，一批一行', () => {
  const lines = encode([mouse(32000, 21000, 0xc001), mouse(32000, 21000, 0xc003), key(0x41, 30, 0), key(0x41, 30, 2)]);
  assert.deepEqual(lines, ['m:32000:21000:0:49153 m:32000:21000:0:49155 k:65:30:0 k:65:30:2']);
});

test('encode：滚轮往下是负数，按无符号 32 位写；按 Unicode 注入的字符 wVk 是 0', () => {
  assert.deepEqual(encode([mouse(1, 2, 0x0800, -120 >>> 0)]), ['m:1:2:4294967176:2048']);
  assert.deepEqual(encode([key(0, 0x4e2d, 4), key(0, 0x4e2d, 6)]), ['k:0:20013:4 k:0:20013:6']);
});

test('encode：超过一行的上限就分成几行；空的一批没有行', () => {
  const many = Array.from({ length: MAX_INPUTS + 3 }, (_, i) => key(0, 0x41 + (i % 26), 4));
  const lines = encode(many);
  assert.equal(lines.length, 2);
  assert.equal(lines[0].split(' ').length, MAX_INPUTS);
  assert.equal(lines[1].split(' ').length, 3);
  assert.deepEqual(encode([]), []);
});

test('encode：有不认识的输入就整批不发', () => {
  assert.equal(encode([key(65, 30, 0), { type: 2, u: { hi: {} } }]), null);
  assert.equal(encode([null]), null);
});

test('ready：第一次用时发 INPUT 连上，之后一直用这一条', async () => {
  const env = make();
  assert.equal(env.input.isOpen(), false);
  assert.equal(await env.input.ready(), true);
  assert.equal(await env.input.ready(), true);
  assert.deepEqual(env.streams, [{ line: 'INPUT', timeoutMs: 3000 }]);
  assert.equal(env.input.isOpen(), true);
  assert.match(env.logs[0], /接上了解锁服务的注入通道/);
});

test('ready：同时来两次只连一次', async () => {
  const env = make();
  const [a, b] = await Promise.all([env.input.ready(), env.input.ready()]);
  assert.deepEqual([a, b], [true, true]);
  assert.equal(env.streams.length, 1);
});

test('send：没连着不发；连着就写一行', async () => {
  const env = make();
  assert.equal(env.input.send([key(65, 30, 0)]), false);
  await env.input.ready();
  assert.equal(env.input.send([key(65, 30, 0), key(65, 30, 2)]), true);
  assert.deepEqual(env.conns[0].lines, ['k:65:30:0 k:65:30:2\n']);
});

test('管理员没打开开关：ready 是 false，一段时间里不再试，日志只记一次', async () => {
  const env = make({ results: [{ error: 'refused', line: 'ERR disabled' }] });
  assert.equal(await env.input.ready(), false);
  assert.equal(await env.input.ready(), false);
  assert.equal(env.streams.length, 1);
  assert.equal(env.input.refusal(), 'ERR disabled');
  assert.equal(env.logs.length, 1);
  assert.match(env.logs[0], /没有打开"操作管理员窗口"/);
  env.t += RETRY_AFTER_MS;
  assert.equal(await env.input.ready(), false);
  assert.equal(env.streams.length, 2);
  assert.equal(env.logs.length, 1, '同一个原因不再记');
});

test('retryNow：管理员刚打开了开关，不用等重试间隔', async () => {
  const env = make({ results: [{ error: 'refused', line: 'ERR disabled' }, 'ok'] });
  assert.equal(await env.input.ready(), false);
  env.input.retryNow();
  assert.equal(await env.input.ready(), true);
  assert.equal(env.input.refusal(), '');
});

test('没装解锁服务、是 Mac 上的替身（没有 stream）：ready 是 false', async () => {
  const env = make({ results: [{ error: 'not-found' }] });
  assert.equal(await env.input.ready(), false);
  assert.match(env.logs[0], /没装解锁服务/);
  const mac = createElevatedInput({ pipe: {} });
  assert.equal(await mac.ready(), false);
  assert.equal(mac.send([key(65, 30, 0)]), false);
});

test('stream 抛了错也只是 false', async () => {
  const input = createElevatedInput({
    pipe: { stream: () => Promise.reject(new Error('炸了')) },
    now: () => 0,
  });
  assert.equal(await input.ready(), false);
  assert.equal(input.refusal(), '炸了');
});

test('一分钟没用就关掉；每发一次重新计时；关了以后再用就重新连', async () => {
  const env = make();
  await env.input.ready();
  env.advance(IDLE_CLOSE_MS - 1000);
  assert.equal(env.input.send([key(65, 30, 0)]), true);
  env.advance(IDLE_CLOSE_MS - 1000);
  assert.equal(env.input.isOpen(), true, '中间发过一次，还没到点');
  env.advance(1000);
  assert.equal(env.input.isOpen(), false);
  assert.equal(env.conns[0].closed, true);
  assert.match(env.logs.at(-1), /一分钟没用/);
  assert.equal(await env.input.ready(), true);
  assert.equal(env.streams.length, 2);
});

test('写不进去（服务没了、缓冲区满了）：关掉连接，send 返回 false，过一会儿才重连', async () => {
  let ok = true;
  const env = make({ writeOk: () => ok });
  await env.input.ready();
  ok = false;
  assert.equal(env.input.send([key(65, 30, 0)]), false);
  assert.equal(env.input.isOpen(), false);
  assert.equal(env.conns[0].closed, true);
  assert.equal(await env.input.ready(), false, '刚断，先不重连');
  env.t += RETRY_AFTER_MS;
  ok = true;
  assert.equal(await env.input.ready(), true);
});

test('close：手动关（管理员关了开关）', async () => {
  const env = make();
  await env.input.ready();
  env.input.close();
  assert.equal(env.input.isOpen(), false);
  assert.equal(env.conns[0].closed, true);
  env.input.close();
});
