// 按住"退格"连续删：按下马上发一次，按住一会儿后接着发，松手就停
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KeyRepeat } from '../entry/src/main/ets/logic/KeyRepeat';
import type { InputTimers } from '../entry/src/main/ets/logic/InputSender';

/** 手动推进的假定时器：KeyRepeat 同一时刻最多挂一个 */
class FakeTimers implements InputTimers {
  private now = 0;
  private fn: (() => void) | null = null;
  private at = 0;

  schedule(fn: () => void, delayMs: number): number {
    assert.equal(this.fn, null, '上一个定时器还没取消又挂了一个');
    this.fn = fn;
    this.at = this.now + delayMs;
    return 1;
  }

  cancel(_handle: number): void {
    this.fn = null;
  }

  get idle(): boolean {
    return this.fn === null;
  }

  advance(ms: number): void {
    const end = this.now + ms;
    while (this.fn !== null && this.at <= end) {
      this.now = this.at;
      const run = this.fn;
      this.fn = null;
      run();
    }
    this.now = end;
  }
}

test('点一下只发一次', () => {
  const timers = new FakeTimers();
  const repeat = new KeyRepeat(timers);
  let sent = 0;
  repeat.start(() => ++sent > 0);
  assert.equal(sent, 1);
  timers.advance(KeyRepeat.DELAY_MS - 1);
  repeat.stop();
  timers.advance(5000);
  assert.equal(sent, 1);
  assert.ok(timers.idle);
});

test('按住：过了 DELAY_MS 开始连着发，每 INTERVAL_MS 一次，松手就停', () => {
  const timers = new FakeTimers();
  const repeat = new KeyRepeat(timers);
  let sent = 0;
  repeat.start(() => ++sent > 0);
  timers.advance(KeyRepeat.DELAY_MS);
  assert.equal(sent, 2);
  timers.advance(KeyRepeat.INTERVAL_MS * 3);
  assert.equal(sent, 5);
  repeat.stop();
  timers.advance(5000);
  assert.equal(sent, 5);
});

test('发不出去（画面断了）就不再发，免得一直弹提示', () => {
  const timers = new FakeTimers();
  const repeat = new KeyRepeat(timers);
  let calls = 0;
  repeat.start(() => ++calls < 2);
  timers.advance(5000);
  assert.equal(calls, 2);
  assert.ok(timers.idle);

  calls = 5;
  repeat.start(() => ++calls < 2);
  assert.equal(calls, 6);
  assert.ok(timers.idle);
});

test('没松手又按下（漏了松开）：从头算，不会两串一起发', () => {
  const timers = new FakeTimers();
  const repeat = new KeyRepeat(timers);
  let first = 0;
  let second = 0;
  repeat.start(() => ++first > 0);
  repeat.start(() => ++second > 0);
  timers.advance(KeyRepeat.DELAY_MS + KeyRepeat.INTERVAL_MS);
  assert.equal(first, 1);
  assert.equal(second, 3);
});

test('没按着时松开没有影响', () => {
  const repeat = new KeyRepeat(new FakeTimers());
  repeat.stop();
});
