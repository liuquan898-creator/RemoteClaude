'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createInputQueue } = require('../inputqueue');

const tick = () => new Promise((r) => setImmediate(r));

/** 一个能手动放行的任务：执行时记下名字，等 release() 才结束 */
function gate() {
  let release;
  const p = new Promise((r) => (release = r));
  return { p, release };
}

test('按到达顺序一个个执行，前一个结束才开始下一个', async () => {
  const q = createInputQueue();
  const log = [];
  const g = gate();
  q.push(async () => {
    log.push('a+');
    await g.p;
    log.push('a-');
  });
  q.push(() => log.push('b'));
  q.push(() => log.push('c'));
  await tick();
  assert.deepEqual(log, ['a+']);
  g.release();
  await tick();
  await tick();
  assert.deepEqual(log, ['a+', 'a-', 'b', 'c']);
});

test('队尾连着的同一控制端同一目标的移动只留最后一条，顺序不变', async () => {
  const q = createInputQueue();
  const log = [];
  const g = gate();
  const key = 'm\nv1\n123';
  q.push(async () => {
    log.push('d');
    await g.p;
  });
  for (let i = 1; i <= 5; i++) q.push(() => log.push('m' + i), { coalesce: key });
  q.push(() => log.push('u'));
  for (let i = 6; i <= 8; i++) q.push(() => log.push('m' + i), { coalesce: key });
  assert.equal(q.size(), 4); // d（还没轮到开始）、m5、u、m8
  g.release();
  await new Promise((r) => setTimeout(r, 10));
  // 按下之后积压的 m1～m5 只剩 m5；松开之后的 m6～m8 只剩 m8；松开前后的不合并
  assert.deepEqual(log, ['d', 'm5', 'u', 'm8']);
  assert.equal(q.merged(), 6);
});

test('被合并掉的任务以 undefined 结束，留下的拿到自己的结果', async () => {
  const q = createInputQueue();
  const g = gate();
  q.push(() => g.p);
  const p1 = q.push(() => 1, { coalesce: 'k' });
  const p2 = q.push(() => 2, { coalesce: 'k' });
  g.release();
  assert.equal(await p1, undefined);
  assert.equal(await p2, 2);
});

test('不同控制端、不同目标的移动不合并', async () => {
  const q = createInputQueue();
  const log = [];
  const g = gate();
  q.push(() => g.p);
  q.push(() => log.push('A1'), { coalesce: 'm\nA\n1' });
  q.push(() => log.push('B1'), { coalesce: 'm\nB\n1' });
  q.push(() => log.push('A1b'), { coalesce: 'm\nA\n1' });
  q.push(() => log.push('A2'), { coalesce: 'm\nA\n2' });
  q.push(() => log.push('A2b'), { coalesce: 'm\nA\n2' });
  g.release();
  await new Promise((r) => setTimeout(r, 10));
  // A 的两条中间隔着 B 的，不合并；A 对目标 2 连着的两条合并成一条
  assert.deepEqual(log, ['A1', 'B1', 'A1b', 'A2b']);
});

test('已经开始执行的移动不会被后来的替掉', async () => {
  const q = createInputQueue();
  const log = [];
  const g = gate();
  q.push(
    async () => {
      log.push('m1+');
      await g.p;
      log.push('m1-');
    },
    { coalesce: 'k' }
  );
  await tick(); // m1 已经开始
  assert.equal(q.busy(), true);
  q.push(() => log.push('m2'), { coalesce: 'k' });
  q.push(() => log.push('m3'), { coalesce: 'k' });
  g.release();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(log, ['m1+', 'm1-', 'm3']);
});

test('某个任务抛错（同步或异步）只交给 onError，后面的照常执行', async () => {
  const errors = [];
  const q = createInputQueue({ onError: (err) => errors.push(err.message) });
  const log = [];
  const r1 = q.push(() => {
    throw new Error('同步错');
  });
  const r2 = q.push(async () => {
    throw new Error('异步错');
  });
  const r3 = q.push(() => {
    log.push('c');
    return 'ok';
  });
  await assert.rejects(r1, /同步错/);
  await assert.rejects(r2, /异步错/);
  assert.equal(await r3, 'ok');
  assert.deepEqual(log, ['c']);
  assert.deepEqual(errors, ['同步错', '异步错']);
});

test('没有合并键的事件从不合并', async () => {
  const q = createInputQueue();
  const log = [];
  const g = gate();
  q.push(() => g.p);
  for (let i = 0; i < 3; i++) q.push(() => log.push('w' + i));
  g.release();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(log, ['w0', 'w1', 'w2']);
});
