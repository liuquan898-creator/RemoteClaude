// 安卓端 InputSender 没有单元测试，这里补上：单击的事件顺序、滚轮 16 毫秒合并、小数留到下一次、单条上限、reset，
// 长按后拖动的按下、移动合并、松开
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { InputSender } from '../entry/src/main/ets/logic/InputSender';
import { FontZoom } from '../entry/src/main/ets/logic/FontZoom';
import type { InputTimers } from '../entry/src/main/ets/logic/InputSender';
import { BUTTON_LEFT, BUTTON_RIGHT, MOD_SHIFT } from '../entry/src/main/ets/protocol/Protocol';

/** 手动推进的假定时器 */
class FakeTimers implements InputTimers {
  now = 0;
  private nextId = 1;
  private pending = new Map<number, { at: number; fn: () => void }>();

  schedule(fn: () => void, delayMs: number): number {
    const id = this.nextId++;
    this.pending.set(id, { at: this.now + delayMs, fn });
    return id;
  }

  cancel(handle: number): void {
    this.pending.delete(handle);
  }

  get count(): number {
    return this.pending.size;
  }

  advance(ms: number): void {
    const end = this.now + ms;
    for (;;) {
      let firstId = -1;
      let firstAt = Infinity;
      for (const [id, t] of this.pending) {
        if (t.at <= end && t.at < firstAt) {
          firstAt = t.at;
          firstId = id;
        }
      }
      if (firstId < 0) break;
      const t = this.pending.get(firstId)!;
      this.pending.delete(firstId);
      this.now = t.at;
      t.fn();
    }
    this.now = end;
  }
}

function setup(open = true): { sent: Record<string, unknown>[]; timers: FakeTimers; input: InputSender } {
  const sent: Record<string, unknown>[] = [];
  const timers = new FakeTimers();
  const input = new InputSender((text) => {
    if (!open) return false;
    sent.push(JSON.parse(text) as Record<string, unknown>);
    return true;
  }, timers);
  return { sent, timers, input };
}

const P = { x: 0.25, y: 0.75 };

test('单击按顺序发移动、按下、松开', () => {
  const { sent, input } = setup();
  assert.equal(input.click(P, BUTTON_RIGHT), true);
  assert.deepEqual(sent, [
    { t: 'm', x: 0.25, y: 0.75 },
    { t: 'd', x: 0.25, y: 0.75, b: 2 },
    { t: 'u', x: 0.25, y: 0.75, b: 2 },
  ]);
});

test('通道没开时单击返回 false', () => {
  const { input } = setup(false);
  assert.equal(input.click(P, 0), false);
  assert.equal(input.key('Enter', 0), false);
  assert.equal(input.text('x'), false);
});

test('按键和文字直接发', () => {
  const { sent, input } = setup();
  assert.equal(input.key('Enter', MOD_SHIFT), true);
  assert.equal(input.text('你好 😀'), true);
  assert.deepEqual(sent, [
    { t: 'k', k: 'Enter', m: 2 },
    { t: 't', s: '你好 😀' },
  ]);
});

test('仅 Codex 字号按钮为 Ctrl 加减和还原快捷键加标记，普通组合键原样发送', () => {
  const { sent, input } = setup();
  for (const step of FontZoom.entries) {
    assert.equal(input.key(step.key, step.mods, true), true);
  }
  input.key('=', 1);
  input.key('-', 1, false);
  input.key('0', 1);
  input.key('d', 8, true);
  input.key('=', 0, true);
  assert.deepEqual(sent, [
    { t: 'k', k: '-', m: 1, font: true },
    { t: 'k', k: '0', m: 1, font: true },
    { t: 'k', k: '=', m: 1, font: true },
    { t: 'k', k: '=', m: 1 },
    { t: 'k', k: '-', m: 1 },
    { t: 'k', k: '0', m: 1 },
    { t: 'k', k: 'd', m: 8 },
    { t: 'k', k: '=', m: 0 },
  ]);
});

test('16 毫秒内的滚动合并成一条', () => {
  const { sent, timers, input } = setup();
  input.wheel(P, 0, 50);
  input.wheel(P, 0, 50);
  input.wheel({ x: 0.5, y: 0.5 }, 10, 20.5);
  assert.equal(sent.length, 0);
  timers.advance(15);
  assert.equal(sent.length, 0);
  timers.advance(1);
  // 用最后一次的位置；小数部分 0.5 留着，不够 1 不再发
  assert.deepEqual(sent, [{ t: 'w', x: 0.5, y: 0.5, dx: 10, dy: 120 }]);
  assert.equal(timers.count, 0);
});

test('滚动的小数部分留到下一次', () => {
  const { sent, timers, input } = setup();
  input.wheel(P, 0, 0.6);
  timers.advance(16);
  assert.equal(sent.length, 0); // 不满 1 不发
  input.wheel(P, 0, 0.6);
  timers.advance(16);
  assert.deepEqual(sent, [{ t: 'w', x: 0.25, y: 0.75, dx: 0, dy: 1 }]);
  // 余下 0.2，再来 -1.5 → -1.3，向零取整发 -1
  input.wheel(P, 0, -1.5);
  timers.advance(16);
  assert.deepEqual(sent[1], { t: 'w', x: 0.25, y: 0.75, dx: 0, dy: -1 });
});

test('超过单条上限的分到后面几条里发，每 16 毫秒一条', () => {
  const { sent, timers, input } = setup();
  input.wheel(P, 0, -6000);
  timers.advance(16);
  assert.deepEqual(sent.map((m) => m['dy']), [-2400]);
  timers.advance(16);
  assert.deepEqual(sent.map((m) => m['dy']), [-2400, -2400]);
  timers.advance(16);
  assert.deepEqual(sent.map((m) => m['dy']), [-2400, -2400, -1200]);
  timers.advance(100);
  assert.equal(sent.length, 3);
});

test('reset 丢掉还没发的滚动量', () => {
  const { sent, timers, input } = setup();
  input.wheel(P, 0, 120);
  input.reset();
  assert.equal(timers.count, 0);
  timers.advance(100);
  assert.equal(sent.length, 0);
  // 之后照常
  input.wheel(P, 0, 0.4);
  input.wheel(P, 0, 0.7);
  timers.advance(16);
  assert.deepEqual(sent, [{ t: 'w', x: 0.25, y: 0.75, dx: 0, dy: 1 }]);
});

test('拖动开始：先移过去再按下', () => {
  const { sent, timers, input } = setup();
  assert.equal(input.press(P, BUTTON_LEFT), true);
  assert.deepEqual(sent, [
    { t: 'm', x: 0.25, y: 0.75 },
    { t: 'd', x: 0.25, y: 0.75, b: 0 },
  ]);
  assert.equal(timers.count, 0);
});

test('通道没开时按下返回 false，不再接着发按下', () => {
  const tried: string[] = [];
  const input = new InputSender((text) => {
    tried.push(text);
    return false;
  }, new FakeTimers());
  assert.equal(input.press(P, BUTTON_LEFT), false);
  assert.equal(tried.length, 1);
});

test('拖动中的移动 16 毫秒内合并成一条，用最后的位置', () => {
  const { sent, timers, input } = setup();
  input.moveTo({ x: 0.3, y: 0.3 });
  input.moveTo({ x: 0.4, y: 0.4 });
  input.moveTo({ x: 0.5, y: 0.6 });
  assert.equal(sent.length, 0);
  assert.equal(timers.count, 1);
  timers.advance(15);
  assert.equal(sent.length, 0);
  timers.advance(1);
  assert.deepEqual(sent, [{ t: 'm', x: 0.5, y: 0.6 }]);
  assert.equal(timers.count, 0);
  // 之后再动，下一个 16 毫秒再发一条
  input.moveTo({ x: 0.7, y: 0.7 });
  timers.advance(16);
  assert.deepEqual(sent[1], { t: 'm', x: 0.7, y: 0.7 });
  assert.equal(sent.length, 2);
});

test('松开：还没发的移动丢掉，在松手的位置移过去再松开', () => {
  const { sent, timers, input } = setup();
  input.press(P, BUTTON_LEFT);
  input.moveTo({ x: 0.4, y: 0.4 });
  input.release({ x: 0.5, y: 0.5 }, BUTTON_LEFT);
  assert.equal(timers.count, 0);
  timers.advance(100);
  assert.deepEqual(sent.slice(2), [
    { t: 'm', x: 0.5, y: 0.5 },
    { t: 'u', x: 0.5, y: 0.5, b: 0 },
  ]);
});

test('拖动的移动和滚轮各合并各的', () => {
  const { sent, timers, input } = setup();
  input.moveTo({ x: 0.4, y: 0.4 });
  input.wheel(P, 0, 120);
  assert.equal(timers.count, 2);
  timers.advance(16);
  assert.equal(sent.length, 2);
  assert.ok(sent.some((m) => m['t'] === 'm'));
  assert.ok(sent.some((m) => m['t'] === 'w'));
});

test('reset 也丢掉拖动中还没发的移动', () => {
  const { sent, timers, input } = setup();
  input.moveTo({ x: 0.4, y: 0.4 });
  input.reset();
  assert.equal(timers.count, 0);
  timers.advance(100);
  assert.equal(sent.length, 0);
  // 之后照常
  input.moveTo({ x: 0.6, y: 0.6 });
  timers.advance(16);
  assert.deepEqual(sent, [{ t: 'm', x: 0.6, y: 0.6 }]);
});

test('不传定时器时用全局 setTimeout', async () => {
  const sent: string[] = [];
  const input = new InputSender((text) => {
    sent.push(text);
    return true;
  });
  input.wheel(P, 0, 120);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(sent.length, 1);
  input.reset();
});
