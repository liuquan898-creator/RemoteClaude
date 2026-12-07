'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { FileSender, codeOf } = require('../downloads');

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-get-'));
  return { root, done: () => fs.rmSync(root, { recursive: true, force: true }) };
}

/** 一直读到头，返回 { bytes, sha256 } 或 { code } */
async function readAll(sender, key, id) {
  const parts = [];
  for (;;) {
    const r = await sender.read(key, id);
    if (r.code) return { code: r.code };
    if (r.end) return { bytes: Buffer.concat(parts), sha256: r.sha256 };
    parts.push(Buffer.from(r.bytes));
  }
}

/** 测的是 Windows 才有的东西，Mac 上跳过 */
const winOnly = { skip: process.platform !== 'win32' && '只在 Windows 上跑：只认盘符路径，Mac 版不让下载（docs/03 的 4.10）' };

test('打开、分块读完，字节和 SHA-256 都对，读完后文件关掉', winOnly, async () => {
  const t = setup();
  try {
    const data = crypto.randomBytes(1000);
    const file = path.join(t.root, '报告 v2.bin');
    fs.writeFileSync(file, data);
    const s = new FileSender({ block: 300 });
    const r = await s.open('v1', 'g1', file);
    assert.equal(r.name, '报告 v2.bin');
    assert.equal(r.size, 1000);
    assert.equal(typeof r.mtime, 'number');
    const got = await readAll(s, 'v1', 'g1');
    assert.deepEqual(got.bytes, data);
    assert.equal(got.sha256, crypto.createHash('sha256').update(data).digest('hex'));
    assert.equal(s.transfers.size, 0);
    // 读完了再读：没有这个文件了
    assert.deepEqual(await s.read('v1', 'g1'), { code: 'aborted' });
  } finally {
    t.done();
  }
});

test('空文件：直接读完', winOnly, async () => {
  const t = setup();
  try {
    const file = path.join(t.root, 'empty.txt');
    fs.writeFileSync(file, '');
    const s = new FileSender();
    assert.equal((await s.open('v1', 'g1', file)).size, 0);
    const got = await readAll(s, 'v1', 'g1');
    assert.equal(got.bytes.length, 0);
    assert.equal(got.sha256, crypto.createHash('sha256').digest('hex'));
  } finally {
    t.done();
  }
});

test('打不开的：不存在、是文件夹、太大、路径不对', winOnly, async () => {
  const t = setup();
  try {
    const file = path.join(t.root, 'big.bin');
    fs.writeFileSync(file, Buffer.alloc(101));
    const s = new FileSender({ maxBytes: 100 });
    assert.deepEqual(await s.open('v1', 'g1', path.join(t.root, 'nope.txt')), { code: 'not-found' });
    assert.deepEqual(await s.open('v1', 'g1', t.root), { code: 'not-file' });
    assert.deepEqual(await s.open('v1', 'g1', file), { code: 'file-too-large' });
    assert.deepEqual(await s.open('v1', 'g1', 'relative\\x.txt'), { code: 'bad-request' });
    assert.deepEqual(await s.open('v1', 'g1', '\\\\server\\share\\x.txt'), { code: 'bad-request' });
    assert.deepEqual(await s.open('v1', 'g1', 'C:\\'), { code: 'bad-request' });
    assert.deepEqual(await s.open('v1', '', file), { code: 'bad-request' });
    assert.equal(s.transfers.size, 0);
  } finally {
    t.done();
  }
});

test('id 对不上的读请求不给数据；取消后读不到', async () => {
  const t = setup();
  try {
    const file = path.join(t.root, 'a.txt');
    fs.writeFileSync(file, 'abc');
    const s = new FileSender();
    await s.open('v1', 'g1', file);
    assert.deepEqual(await s.read('v1', 'other'), { code: 'aborted' });
    assert.deepEqual(await s.read('v2', 'g1'), { code: 'aborted' });
    s.abort('v1');
    assert.deepEqual(await s.read('v1', 'g1'), { code: 'aborted' });
  } finally {
    t.done();
  }
});

test('同一个控制端来了新的请求，旧的作废；打开到一半取消的也作废', winOnly, async () => {
  const t = setup();
  try {
    const a = path.join(t.root, 'a.txt');
    const b = path.join(t.root, 'b.txt');
    fs.writeFileSync(a, 'aaa');
    fs.writeFileSync(b, 'bbbb');
    const s = new FileSender();
    // 两个请求同时在打开：后来的赢
    const [ra, rb] = await Promise.all([s.open('v1', 'g1', a), s.open('v1', 'g2', b)]);
    assert.deepEqual(ra, { code: 'aborted' });
    assert.equal(rb.size, 4);
    assert.deepEqual(await s.read('v1', 'g1'), { code: 'aborted' });
    assert.equal((await readAll(s, 'v1', 'g2')).bytes.toString(), 'bbbb');
    // 打开到一半取消了
    const p = s.open('v1', 'g3', a);
    s.abort('v1');
    assert.deepEqual(await p, { code: 'aborted' });
    assert.equal(s.transfers.size, 0);
    assert.equal(s.opening.size, 0);
    // 不同的控制端互不影响
    await s.open('v1', 'g4', a);
    await s.open('v2', 'g5', b);
    assert.equal((await readAll(s, 'v1', 'g4')).bytes.toString(), 'aaa');
    assert.equal((await readAll(s, 'v2', 'g5')).bytes.toString(), 'bbbb');
  } finally {
    t.done();
  }
});

test('读的过程中文件变短了：file-changed；变长了只读到打开时的大小', winOnly, async () => {
  const t = setup();
  try {
    const file = path.join(t.root, 'log.txt');
    fs.writeFileSync(file, 'x'.repeat(10));
    const s = new FileSender({ block: 4 });
    await s.open('v1', 'g1', file);
    fs.writeFileSync(file, 'y'.repeat(20));
    const got = await readAll(s, 'v1', 'g1');
    assert.equal(got.bytes.toString(), 'y'.repeat(10));

    await s.open('v1', 'g2', file);
    assert.equal((await s.read('v1', 'g2')).bytes.length, 4);
    fs.truncateSync(file, 5);
    assert.deepEqual(await s.read('v1', 'g2'), { code: 'file-changed' });
    assert.equal(s.transfers.size, 0);
  } finally {
    t.done();
  }
});

test('错误码', () => {
  assert.equal(codeOf({ code: 'ENOENT' }), 'not-found');
  assert.equal(codeOf({ code: 'EACCES' }), 'denied');
  assert.equal(codeOf({ code: 'EPERM' }), 'denied');
  assert.equal(codeOf({ code: 'EBUSY' }), 'in-use');
  assert.equal(codeOf({ code: 'EIO' }), 'file-failed');
  assert.equal(codeOf(null), 'file-failed');
});
