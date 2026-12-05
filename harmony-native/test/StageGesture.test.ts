// 画面区手势状态机。安卓端的手势写在 RemoteStageView.kt 里、没有单元测试，这里按它的规则补上：
// 轻点、双击、长按、单指滚动和挪画面、两指缩放和滚动、惯性、撞边停、长按后拖、Cancel 时的收尾
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { StageGesture } from '../entry/src/main/ets/logic/StageGesture';
import { InputSender } from '../entry/src/main/ets/logic/InputSender';
import type { InputTimers } from '../entry/src/main/ets/logic/InputSender';
import { BUTTON_LEFT } from '../entry/src/main/ets/protocol/Protocol';
import type { RemotePoint } from '../entry/src/main/ets/logic/RemotePoint';
import { Viewport } from '../entry/src/main/ets/logic/Viewport';

/** 手动推进的假定时器，兼当时钟 */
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

interface Ev {
  t: 'tap' | 'long' | 'feedback' | 'scroll' | 'viewport' | 'dragStart' | 'dragMove' | 'dragEnd';
  p?: RemotePoint;
  dx?: number;
  dy?: number;
}

const SLOP = 24;
const DOUBLE_TAP_SLOP = 300;
const EPS = 1e-6;

function near(actual: number, expected: number, eps: number = EPS): void {
  assert.ok(Math.abs(actual - expected) <= eps, `期望 ${expected}，实际 ${actual}`);
}

/** 854×1380 的竖长窗口，显示在 1080×1600 的手机画面区里（同 Viewport.test.ts）：左右各有约 45 像素的黑边 */
function phone(): Viewport {
  const vp = new Viewport();
  vp.setStageSize(1080, 1600);
  vp.setVideoSize(854, 1380);
  return vp;
}

function setup(vp: Viewport = phone()): { g: StageGesture; vp: Viewport; timers: FakeTimers; events: Ev[] } {
  const timers = new FakeTimers();
  const events: Ev[] = [];
  const g = new StageGesture(vp, {
    onTap: (p) => events.push({ t: 'tap', p }),
    onLongPress: (p) => events.push({ t: 'long', p }),
    onLongPressFeedback: () => events.push({ t: 'feedback' }),
    onScroll: (p, dx, dy) => events.push({ t: 'scroll', p, dx, dy }),
    onViewportChanged: () => events.push({ t: 'viewport' }),
    onDragStart: (p) => events.push({ t: 'dragStart', p }),
    onDragMove: (p) => events.push({ t: 'dragMove', p }),
    onDragEnd: (p) => events.push({ t: 'dragEnd', p }),
  }, timers, () => timers.now);
  g.touchSlop = SLOP;
  g.doubleTapSlop = DOUBLE_TAP_SLOP;
  return { g, vp, timers, events };
}

function kinds(events: Ev[]): string[] {
  return events.map((e) => e.t);
}

function count(events: Ev[], t: Ev['t']): number {
  return events.filter((e) => e.t === t).length;
}

function pt(x: number, y: number): { x: number; y: number } {
  return { x, y };
}

/** 单指从 (x, y) 起每 10 毫秒挪 (stepX, stepY)，挪 n 次 */
function swipe(s: ReturnType<typeof setup>, x: number, y: number, stepX: number, stepY: number, n: number): void {
  s.g.down(x, y);
  for (let i = 1; i <= n; i++) {
    s.timers.advance(10);
    s.g.move([pt(x + stepX * i, y + stepY * i)]);
  }
}

/** 两指放下：先放 a，5 毫秒后再放 b */
function twoFingers(s: ReturnType<typeof setup>, a: { x: number; y: number }, b: { x: number; y: number }): void {
  s.g.down(a.x, a.y);
  s.timers.advance(5);
  s.g.pointerDown([a, b]);
}

// ------------------------------------------------------------------ 轻点、双击、长按

test('轻点：在按下的位置左键单击，手指抖动不超过容差照样算轻点', () => {
  const s = setup();
  s.g.down(540, 800);
  s.timers.advance(80);
  s.g.move([pt(550, 805)]);
  s.g.up(0);
  assert.deepEqual(kinds(s.events), ['tap']);
  near(s.events[0].p!.x, 0.5, 1e-4);
  near(s.events[0].p!.y, 0.5, 1e-4);
  // 长按的定时器已经撤了
  assert.equal(s.timers.count, 0);
  s.timers.advance(1000);
  assert.deepEqual(kinds(s.events), ['tap']);
});

test('点在黑边上什么都不发', () => {
  const s = setup();
  s.g.down(10, 800);
  s.g.up(0);
  s.g.down(10, 800);
  s.timers.advance(1000);
  s.g.up(0);
  assert.deepEqual(s.events, []);
});

test('双击：第二下落在差不多的位置、间隔够短就用第一下的坐标', () => {
  const s = setup();
  s.g.down(540, 800);
  s.g.up(0);
  s.timers.advance(150);
  s.g.down(560, 830);
  s.g.up(0);
  assert.deepEqual(kinds(s.events), ['tap', 'tap']);
  assert.deepEqual(s.events[1].p, s.events[0].p);

  // 隔得太久：按自己的位置
  s.timers.advance(StageGesture.DOUBLE_TAP_MS + 1);
  s.g.down(560, 830);
  s.g.up(0);
  assert.notDeepEqual(s.events[2].p, s.events[0].p);
  near(s.events[2].p!.y, 830 / 1600, 1e-4);

  // 离得太远：也按自己的位置
  s.timers.advance(100);
  s.g.down(560, 830 + DOUBLE_TAP_SLOP + 10);
  s.g.up(0);
  assert.notDeepEqual(s.events[3].p, s.events[2].p);
});

test('长按：到时间震动并右键单击，之后抬手不再点', () => {
  const s = setup();
  s.g.down(540, 800);
  s.timers.advance(StageGesture.LONG_PRESS_MS - 1);
  assert.deepEqual(s.events, []);
  s.timers.advance(1);
  assert.deepEqual(kinds(s.events), ['feedback', 'long']);
  near(s.events[1].p!.x, 0.5, 1e-4);
  // 长按之后手指再动、抬起都不触发别的
  s.g.move([pt(700, 1000)]);
  s.g.up(0);
  assert.deepEqual(kinds(s.events), ['feedback', 'long']);
});

test('按下后先拖动了就不算长按', () => {
  const s = setup();
  s.g.down(540, 800);
  s.timers.advance(100);
  s.g.move([pt(540, 800 + SLOP + 1)]);
  s.timers.advance(2000);
  assert.equal(count(s.events, 'long'), 0);
  assert.equal(count(s.events, 'feedback'), 0);
});

// ------------------------------------------------------------------ 单指：放大前滚动，放大后挪画面

test('没放大时单指竖着拖是滚动，第一下连起手那段一起算', () => {
  const s = setup();
  const k = s.vp.remotePerScreenPx;
  s.g.down(540, 800);
  s.g.move([pt(540, 840)]);
  s.g.move([pt(545, 860)]);
  assert.deepEqual(kinds(s.events), ['scroll', 'scroll']);
  near(s.events[0].dx!, 0);
  near(s.events[0].dy!, 40 * k);
  // 竖着起手后只发竖向滚动，横向的抖动不算
  near(s.events[1].dx!, 0);
  near(s.events[1].dy!, 20 * k);
  // 落点是按下的位置
  near(s.events[1].p!.y, 0.5, 1e-4);
  assert.equal(s.vp.isZoomed, false);
});

test('没放大时横向位移超过纵向两倍才算横向滚动，手指向右是向左滚', () => {
  const s = setup();
  const k = s.vp.remotePerScreenPx;
  s.g.down(540, 800);
  s.g.move([pt(640, 810)]);
  assert.deepEqual(kinds(s.events), ['scroll']);
  near(s.events[0].dx!, -100 * k);
  near(s.events[0].dy!, 0);

  const t = setup();
  t.g.down(540, 800);
  t.g.move([pt(580, 830)]);
  near(t.events[0].dx!, 0);
  near(t.events[0].dy!, 30 * t.vp.remotePerScreenPx);
});

test('在黑边上单指拖也能滚动，落点是画面区正中间，惯性也落在那儿', () => {
  const s = setup();
  const k = s.vp.remotePerScreenPx;
  // x=10 在左边的黑边上，y=300 偏上
  swipe(s, 10, 300, 0, 40, 5);
  assert.equal(count(s.events, 'scroll'), 5);
  near(s.events[0].dy!, 40 * k);
  for (const e of s.events) {
    near(e.p!.x, 0.5, 1e-4);
    near(e.p!.y, 0.5, 1e-4);
  }
  s.g.up(0);
  s.timers.advance(StageGesture.FLING_FRAME_MS);
  assert.equal(count(s.events, 'scroll'), 6);
  assert.deepEqual(s.events[5].p, s.events[0].p);

  // 横着拖也一样
  const t = setup();
  t.g.down(1070, 800);
  t.g.move([pt(970, 805)]);
  assert.deepEqual(kinds(t.events), ['scroll']);
  near(t.events[0].dx!, 100 * t.vp.remotePerScreenPx);
  near(t.events[0].p!.x, 0.5, 1e-4);
});

test('横屏：竖长窗口两边黑边很宽，在黑边上拖照样滚动', () => {
  const vp = new Viewport();
  vp.setStageSize(2000, 1000);
  vp.setVideoSize(640, 1030);
  const s = setup(vp);
  // 画面只占中间约 620 像素宽，x=200 在左边的黑边上
  assert.equal(vp.toRemote(200, 500), null);
  swipe(s, 200, 900, 0, -40, 3);
  assert.equal(count(s.events, 'scroll'), 3);
  assert.ok(s.events[0].dy! < 0);
  near(s.events[0].p!.x, 0.5, 1e-4);
  near(s.events[0].p!.y, 0.5, 1e-4);
});

test('放大后单指往哪拖都是挪画面，不发滚动', () => {
  const s = setup();
  s.vp.zoomAt(540, 800, 2);
  assert.ok(s.vp.canPan);
  const x0 = s.vp.panX;
  const y0 = s.vp.panY;
  s.g.down(540, 800);
  s.g.move([pt(500, 760)]);
  s.g.move([pt(480, 770)]);
  assert.deepEqual(kinds(s.events), ['viewport', 'viewport']);
  near(s.vp.panX, x0 - 60, 1e-6);
  near(s.vp.panY, y0 - 30, 1e-6);
});

// ------------------------------------------------------------------ 两指

test('两指距离先变是缩放：从定下来那一刻起算，不发滚动', () => {
  const s = setup();
  twoFingers(s, pt(440, 800), pt(640, 800));
  // 距离 200 -> 280，中点不动
  s.g.move([pt(400, 800), pt(680, 800)]);
  near(s.vp.zoom, 1, 1e-9);
  s.g.move([pt(380, 800), pt(700, 800)]);
  near(s.vp.zoom, 320 / 280, 1e-9);
  assert.equal(count(s.events, 'scroll'), 0);
  assert.ok(count(s.events, 'viewport') >= 2);
});

test('两指中点先动是滚动：滚动量按中点算，不缩放', () => {
  const s = setup();
  const k = s.vp.remotePerScreenPx;
  twoFingers(s, pt(440, 800), pt(640, 800));
  s.g.move([pt(440, 840), pt(640, 840)]);
  s.g.move([pt(440, 850), pt(640, 870)]);
  assert.deepEqual(kinds(s.events), ['scroll', 'scroll']);
  near(s.events[0].dy!, 40 * k);
  near(s.events[1].dy!, 20 * k);
  near(s.vp.zoom, 1, 1e-9);
  // 落点是两指放下时的中点
  near(s.events[0].p!.x, 0.5, 1e-4);
  near(s.events[0].p!.y, 0.5, 1e-4);
});

test('两指同一下都超过容差时比谁大：距离变化大是缩放，中点移动大是滚动', () => {
  // 距离 200 -> 240（变 40），中点下移 30
  const a = setup();
  twoFingers(a, pt(440, 800), pt(640, 800));
  a.g.move([pt(420, 830), pt(660, 830)]);
  a.g.move([pt(400, 830), pt(680, 830)]);
  assert.equal(count(a.events, 'scroll'), 0);
  assert.ok(a.vp.zoom > 1);

  // 距离 200 -> 230（变 30），中点下移 40
  const b = setup();
  twoFingers(b, pt(440, 800), pt(640, 800));
  b.g.move([pt(425, 840), pt(655, 840)]);
  assert.deepEqual(kinds(b.events), ['scroll']);
  near(b.vp.zoom, 1, 1e-9);

  // 都没超过容差：还没定，什么都不做
  const c = setup();
  twoFingers(c, pt(440, 800), pt(640, 800));
  c.g.move([pt(435, 810), pt(645, 810)]);
  assert.deepEqual(c.events, []);
});

test('双指滚动的落点在黑边上时改到画面区正中间', () => {
  const s = setup();
  // 两指中点 (10, 300)，在左边的黑边上
  twoFingers(s, pt(0, 300), pt(20, 300));
  s.g.move([pt(0, 340), pt(20, 340)]);
  assert.deepEqual(kinds(s.events), ['scroll']);
  near(s.events[0].p!.x, 0.5, 1e-4);
  near(s.events[0].p!.y, 0.5, 1e-4);
});

test('双指操作中抬起一指后，剩下那指不再触发任何操作', () => {
  const s = setup();
  twoFingers(s, pt(440, 800), pt(640, 800));
  s.g.move([pt(400, 800), pt(680, 800)]);
  s.g.up(1);
  const before = s.events.length;
  const zoom = s.vp.zoom;
  s.g.move([pt(400, 900)]);
  s.g.move([pt(300, 1100)]);
  s.g.up(0);
  assert.equal(s.events.length, before);
  near(s.vp.zoom, zoom, 1e-9);
  assert.equal(s.timers.count, 0);
});

// ------------------------------------------------------------------ 惯性

test('快速滑动松手后接着滚，越来越慢，最后停下', () => {
  const s = setup();
  swipe(s, 540, 600, 0, 40, 5);
  s.g.up(0);
  const n = count(s.events, 'scroll');
  assert.equal(n, 5);
  assert.equal(s.timers.count, 1);
  s.timers.advance(StageGesture.FLING_FRAME_MS);
  assert.equal(count(s.events, 'scroll'), n + 1);
  const first = s.events[n];
  near(first.p!.y, 600 / 1600, 1e-4);
  assert.ok(first.dy! > 0);
  s.timers.advance(5000);
  assert.equal(s.timers.count, 0);
  const flings = s.events.slice(n).filter((e) => e.t === 'scroll');
  assert.ok(flings.length > 10);
  assert.ok(flings[flings.length - 1].dy! < flings[0].dy!);
});

test('慢慢拖、或者停住了再松手，没有惯性', () => {
  const slow = setup();
  swipe(slow, 540, 600, 0, 1, 40);
  slow.g.up(0);
  assert.equal(slow.timers.count, 0);

  const paused = setup();
  swipe(paused, 540, 600, 0, 40, 5);
  paused.timers.advance(StageGesture.VELOCITY_STALE_MS + 10);
  paused.g.up(0);
  assert.equal(paused.timers.count, 0);
});

test('双指快速拖动后抬起一指：按两指中点的速度起惯性，落点不变', () => {
  const s = setup();
  twoFingers(s, pt(440, 600), pt(640, 600));
  for (let i = 1; i <= 5; i++) {
    s.timers.advance(10);
    s.g.move([pt(440, 600 + 40 * i), pt(640, 600 + 40 * i)]);
  }
  s.g.up(1);
  const n = s.events.length;
  assert.equal(s.timers.count, 1);
  // 剩下那指的移动不算
  s.g.move([pt(440, 1000)]);
  assert.equal(s.events.length, n);
  s.timers.advance(StageGesture.FLING_FRAME_MS);
  assert.equal(s.events.length, n + 1);
  assert.equal(s.events[n].t, 'scroll');
  assert.deepEqual(s.events[n].p, s.events[0].p);
  s.g.up(0);
  s.timers.advance(5000);
  assert.equal(s.timers.count, 0);
});

test('再按下就停掉惯性', () => {
  const s = setup();
  swipe(s, 540, 600, 0, 40, 5);
  s.g.up(0);
  s.timers.advance(StageGesture.FLING_FRAME_MS * 3);
  const n = count(s.events, 'scroll');
  s.g.down(540, 800);
  s.timers.advance(StageGesture.FLING_FRAME_MS * 10);
  assert.equal(count(s.events, 'scroll'), n);
});

test('挪画面也有惯性，撞到边的方向停，另一个方向接着走完', () => {
  const s = setup();
  s.vp.zoomAt(540, 800, 2);
  // 向右下快速挪：横向离左边只剩 250 像素，纵向还早
  swipe(s, 300, 800, 40, 10, 5);
  s.g.up(0);
  const panY = s.vp.panY;
  assert.ok(s.vp.panX < 0);
  assert.equal(s.timers.count, 1);
  s.timers.advance(300);
  near(s.vp.panX, 0, 1e-9);
  assert.ok(s.vp.panY > panY);
  assert.equal(s.timers.count, 1);
  s.timers.advance(5000);
  assert.equal(s.timers.count, 0);
  assert.ok(s.vp.panY < 0);
});

test('挪画面一路撞到边就停，不用等速度降下来', () => {
  const s = setup();
  s.vp.zoomAt(540, 800, 2);
  swipe(s, 300, 800, 40, 0, 5);
  s.g.up(0);
  // 自然衰减到停要将近一秒，撞边早得多
  s.timers.advance(400);
  near(s.vp.panX, 0, 1e-9);
  assert.equal(s.timers.count, 0);
});

// ------------------------------------------------------------------ 长按后拖（看整个桌面）

test('长按后不拖直接松手：到时间只震动，松手才右键', () => {
  const s = setup();
  s.g.dragEnabled = true;
  s.g.down(540, 800);
  s.timers.advance(StageGesture.LONG_PRESS_MS);
  assert.deepEqual(kinds(s.events), ['feedback']);
  s.g.move([pt(545, 805)]);
  s.g.up(0);
  assert.deepEqual(kinds(s.events), ['feedback', 'long']);
  near(s.events[1].p!.x, 0.5, 1e-4);
});

test('长按后接着拖：在按下的位置按下左键，跟着手指移动（贴边），松手在最后的位置松开', () => {
  const s = setup();
  s.g.dragEnabled = true;
  s.g.down(540, 800);
  s.timers.advance(StageGesture.LONG_PRESS_MS);
  s.g.move([pt(600, 900)]);
  // 拖到画面外的黑边上：贴着边
  s.g.move([pt(5, 900)]);
  // 多放一根手指不打断拖动
  s.g.pointerDown([pt(5, 900), pt(300, 300)]);
  s.g.move([pt(20, 950), pt(300, 300)]);
  s.g.up(1);
  s.g.up(0);
  assert.deepEqual(kinds(s.events), ['feedback', 'dragStart', 'dragMove', 'dragMove', 'dragMove', 'dragEnd']);
  near(s.events[1].p!.x, 0.5, 1e-4);
  near(s.events[3].p!.x, 0, 1e-9);
  assert.deepEqual(s.events[5].p, s.events[4].p);
  assert.equal(count(s.events, 'long'), 0);
});

/**
 * 画面区的接法（RemoteStage.ets → RemoteController.dragStart/dragMove/dragEnd）：
 * 拖动开始、移动、结束接到 InputSender 的 press、moveTo、release，按的是左键
 */
function wired(): { g: StageGesture; timers: FakeTimers; sent: Record<string, unknown>[] } {
  const timers = new FakeTimers();
  const sent: Record<string, unknown>[] = [];
  const input = new InputSender((text) => {
    sent.push(JSON.parse(text) as Record<string, unknown>);
    return true;
  }, timers);
  const g = new StageGesture(phone(), {
    onTap: (p) => input.click(p, 0),
    onLongPress: (p) => input.click(p, 2),
    onLongPressFeedback: () => {},
    onScroll: (p, dx, dy) => input.wheel(p, dx, dy),
    onViewportChanged: () => {},
    onDragStart: (p) => input.press(p, BUTTON_LEFT),
    onDragMove: (p) => input.moveTo(p),
    onDragEnd: (p) => input.release(p, BUTTON_LEFT),
  }, timers, () => timers.now);
  g.touchSlop = SLOP;
  g.dragEnabled = true;
  return { g, timers, sent };
}

test('接上发送后：长按拖动发出按下、合并后的移动、松开，全是左键', () => {
  const s = wired();
  s.g.down(540, 800);
  s.timers.advance(StageGesture.LONG_PRESS_MS);
  // 每 5 毫秒动一下，比 16 毫秒密
  for (let i = 1; i <= 8; i++) {
    s.timers.advance(5);
    s.g.move([pt(540 + i * 10, 800 + i * 10)]);
  }
  s.g.up(0);
  s.timers.advance(100);
  const ts = s.sent.map((m) => m['t']);
  assert.deepEqual(ts.slice(0, 2), ['m', 'd']);
  assert.deepEqual(ts.slice(-2), ['m', 'u']);
  // 8 次移动合并成了少得多的几条
  const moves = ts.slice(2, -2);
  assert.ok(moves.every((t) => t === 'm'));
  assert.ok(moves.length >= 1 && moves.length < 8, `中间的移动有 ${moves.length} 条`);
  assert.equal(s.sent[1]['b'], 0);
  assert.equal(s.sent[s.sent.length - 1]['b'], 0);
  near(s.sent[1]['x'] as number, 0.5, 1e-4);
  assert.equal(s.timers.count, 0);
});

test('接上发送后：拖到一半被系统打断（Cancel）也发松开，电脑上左键不会一直按着', () => {
  const s = wired();
  s.g.down(540, 800);
  s.timers.advance(StageGesture.LONG_PRESS_MS);
  s.g.move([pt(600, 900)]);
  s.g.cancel();
  s.timers.advance(100);
  const ts = s.sent.map((m) => m['t']);
  assert.deepEqual(ts, ['m', 'd', 'm', 'u']);
  assert.equal(s.sent[3]['b'], 0);
  assert.equal(s.timers.count, 0);
});

test('接上发送后：长按不拖直接松手是右键单击，不按左键', () => {
  const s = wired();
  s.g.down(540, 800);
  s.timers.advance(StageGesture.LONG_PRESS_MS);
  s.g.up(0);
  assert.deepEqual(s.sent.map((m) => m['t']), ['m', 'd', 'u']);
  assert.equal(s.sent[1]['b'], 2);
});

// ------------------------------------------------------------------ Cancel

test('Cancel：轻点、长按都不发', () => {
  const s = setup();
  s.g.down(540, 800);
  s.g.cancel();
  s.timers.advance(2000);
  assert.deepEqual(s.events, []);
  assert.equal(s.timers.count, 0);

  s.g.dragEnabled = true;
  s.g.down(540, 800);
  s.timers.advance(StageGesture.LONG_PRESS_MS);
  s.g.cancel();
  s.g.up(0);
  assert.deepEqual(kinds(s.events), ['feedback']);
});

test('Cancel：拖到一半被打断也要在最后的位置松开左键', () => {
  const s = setup();
  s.g.dragEnabled = true;
  s.g.down(540, 800);
  s.timers.advance(StageGesture.LONG_PRESS_MS);
  s.g.move([pt(600, 900)]);
  s.g.cancel();
  assert.deepEqual(kinds(s.events), ['feedback', 'dragStart', 'dragMove', 'dragEnd']);
  assert.deepEqual(s.events[3].p, s.events[2].p);
  // 之后的移动、抬手都不再发
  s.g.move([pt(700, 1000)]);
  s.g.up(0);
  assert.equal(s.events.length, 4);
});

test('Cancel：滚到一半被打断不起惯性', () => {
  const s = setup();
  swipe(s, 540, 600, 0, 40, 5);
  s.g.cancel();
  s.g.up(0);
  assert.equal(s.timers.count, 0);
});

test('dispose：拖着的松开，惯性停掉', () => {
  const s = setup();
  swipe(s, 540, 600, 0, 40, 5);
  s.g.up(0);
  assert.equal(s.timers.count, 1);
  s.g.dispose();
  assert.equal(s.timers.count, 0);

  const d = setup();
  d.g.dragEnabled = true;
  d.g.down(540, 800);
  d.timers.advance(StageGesture.LONG_PRESS_MS);
  d.g.move([pt(600, 900)]);
  d.g.dispose();
  assert.equal(d.events[d.events.length - 1].t, 'dragEnd');
});
