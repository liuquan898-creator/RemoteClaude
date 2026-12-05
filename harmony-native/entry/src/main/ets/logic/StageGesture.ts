import { GlobalTimers } from './InputSender';
import type { InputTimers } from './InputSender';
import type { RemotePoint } from './RemotePoint';
import type { Viewport } from './Viewport';

/** 画面区里一根手指的位置，单位是屏幕像素 */
export interface StagePoint {
  x: number;
  y: number;
}

/** 手势翻译出来的操作。坐标都已换算成远程相对坐标 */
export interface StageGestureListener {
  /** 轻点：左键单击 */
  onTap: (p: RemotePoint) => void;
  /** 长按：右键单击 */
  onLongPress: (p: RemotePoint) => void;
  /** 长按到时间了（手指还没抬）：震动一下 */
  onLongPressFeedback: () => void;
  /** 滚动远程内容。dx、dy 是远程像素数，dy 为正表示向上滚（内容向下移动） */
  onScroll: (p: RemotePoint, dx: number, dy: number) => void;
  /** 挪了或缩放了本地画面（视口变了），画面要重新摆 */
  onViewportChanged: () => void;
  /** 长按后开始拖：在 p 按下左键 */
  onDragStart: (p: RemotePoint) => void;
  /** 拖动中，p 贴着画面边缘，不会落到画面外 */
  onDragMove: (p: RemotePoint) => void;
  /** 松手（或手势被打断）：在 p 松开左键 */
  onDragEnd: (p: RemotePoint) => void;
}

/**
 * pan：单指挪本地画面；armed：长按到时间了、等着看拖不拖；drag：按着左键在拖；
 * two：两指刚放下，还没看出是拖动还是缩放；twoScroll：双指拖动滚动远程内容；pinch：双指缩放；
 * done：这次手势已经有了结果（右键、双指抬起一指），剩下的手指不再触发任何操作，直到全部抬起
 */
type Mode = 'idle' | 'tap' | 'scroll' | 'pan' | 'two' | 'twoScroll' | 'pinch' | 'done' | 'armed' | 'drag';

/** 惯性的种类：接着发滚轮，或接着挪画面 */
type FlingKind = 'none' | 'scroll' | 'pan';

/** 一次移动的记录，用来算松手时的速度 */
interface Sample {
  t: number;
  x: number;
  y: number;
}

/** 速度（屏幕像素/秒） */
interface Velocity {
  vx: number;
  vy: number;
}

function distance(points: StagePoint[]): number {
  return Math.max(1, Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y));
}

function midX(points: StagePoint[]): number {
  return (points[0].x + points[1].x) / 2;
}

function midY(points: StagePoint[]): number {
  return (points[0].y + points[1].y) / 2;
}

function clampFling(v: number): number {
  return Math.min(Math.max(v, -StageGesture.MAX_FLING_VELOCITY), StageGesture.MAX_FLING_VELOCITY);
}

/**
 * 画面区的触摸手势状态机：输入按下、移动、抬起、取消（坐标是屏幕像素），输出远程操作和本地画面的挪动、缩放。
 * 对照安卓端 video/RemoteStageView.kt（网页端 web/app.js 的触摸部分同一套规则）。
 *
 *   单指轻点      -> 左键单击；连续两次轻点落在差不多的位置用同一个坐标，电脑认得出双击
 *   单指长按      -> 右键单击，带震动
 *   单指拖动      -> 没放大时滚动远程内容（起手定方向）；放大后挪本地画面，往哪个方向都行。松手后都有惯性
 *   双指拖动      -> 滚动远程内容，落点是两指放下时的中点，松手后有惯性
 *   双指张开/捏合 -> 缩放本地画面（同时跟着两指中点挪），不发事件
 *
 * 双指是拖动还是缩放，看起手时两指距离的变化和中点的移动哪个先超过触摸容差，定了就不再变。
 * 滚动（单指、双指）在画面外的黑边上起手也算，落点改用画面区正中间（Viewport.scrollPoint）；轻点、长按落在黑边上不发。
 *
 * dragEnabled 打开时（看整个桌面，协议文档 2.11）长按改成：震动一下后不松手接着拖 = 按住左键拖（拖窗口、框选文字），
 * 不拖直接松手才是右键单击。
 *
 * 纯逻辑，不依赖鸿蒙接口，有单元测试（harmony-native/test）。只在主线程（UI 线程）使用。
 */
export class StageGesture {
  static readonly LONG_PRESS_MS = 550;
  static readonly DOUBLE_TAP_MS = 400;
  /** 松手速度（屏幕像素/秒）超过这个才有惯性 */
  static readonly MIN_FLING_VELOCITY = 150;
  static readonly MAX_FLING_VELOCITY = 8000;
  /** 惯性：速度按这个时间常数指数衰减 */
  static readonly FLING_TIME_CONSTANT_S = 0.3;
  /** 低于这个速度（屏幕像素/秒）就停下，免得松手后拖出一长串很小的滚动 */
  static readonly FLING_STOP_VELOCITY = 200;
  /** 惯性每隔这么久走一步 */
  static readonly FLING_FRAME_MS = 16;
  /** 算松手速度只看最近这么久的移动 */
  static readonly VELOCITY_WINDOW_MS = 100;
  /** 松手前这么久没动过就当手指停下了，没有惯性 */
  static readonly VELOCITY_STALE_MS = 40;

  /** 轻点判定的手指容差（屏幕像素），相当于安卓的 scaledTouchSlop。画面区按屏幕密度设 */
  touchSlop = 24;
  /** 连续两次轻点相距不到这么多（屏幕像素）才算双击 */
  doubleTapSlop = 300;
  /** 长按后拖动 = 按住左键拖（看整个桌面时打开） */
  dragEnabled = false;

  private readonly vp: Viewport;
  private readonly listener: StageGestureListener;
  private readonly timers: InputTimers;
  private readonly now: () => number;

  private mode: Mode = 'idle';
  private downX = 0;
  private downY = 0;
  private lastX = 0;
  private lastY = 0;
  private downPoint: RemotePoint | null = null;
  private dragPoint: RemotePoint | null = null;
  private verticalAxis = true;
  private samples: Sample[] = [];
  private longPressHandle: number | null = null;

  private pinchStartDistance = 1;
  private pinchStartZoom = 1;
  private pinchMidX = 0;
  private pinchMidY = 0;
  /** 两指放下时的中点 */
  private twoDownX = 0;
  private twoDownY = 0;

  private lastTapAt = 0;
  private lastTapX = 0;
  private lastTapY = 0;
  private lastTapPoint: RemotePoint | null = null;

  private flingKind: FlingKind = 'none';
  private flingVX = 0;
  private flingVY = 0;
  private flingLast = 0;
  private flingPoint: RemotePoint | null = null;
  private flingVertical = true;
  private flingHandle: number | null = null;

  /**
   * @param vp 画面的摆放，挪画面、缩放直接改它，改完调 onViewportChanged
   * @param timers 不传用全局的 setTimeout / clearTimeout
   * @param now 当前时间（毫秒），不传用 Date.now
   */
  constructor(vp: Viewport, listener: StageGestureListener, timers: InputTimers | null = null,
    now: (() => number) | null = null) {
    this.vp = vp;
    this.listener = listener;
    this.timers = timers ?? new GlobalTimers();
    this.now = now ?? ((): number => Date.now());
  }

  /** 第一根手指按下 */
  down(x: number, y: number): void {
    this.stopFling();
    this.cancelLongPress();
    this.mode = 'tap';
    this.downX = x;
    this.downY = y;
    this.lastX = x;
    this.lastY = y;
    this.downPoint = this.vp.toRemote(x, y);
    this.dragPoint = null;
    this.samples = [];
    this.track(x, y);
    this.longPressHandle = this.timers.schedule(() => {
      this.longPressHandle = null;
      this.onLongPressTime();
    }, StageGesture.LONG_PRESS_MS);
  }

  /** 又按下一根手指；points 是按下后屏幕上所有的手指 */
  pointerDown(points: StagePoint[]): void {
    this.cancelLongPress();
    // 正在拖时多放一根手指不打断拖动
    if (this.mode === 'drag') return;
    if (points.length === 2) {
      this.mode = 'two';
      this.pinchStartDistance = distance(points);
      this.twoDownX = midX(points);
      this.twoDownY = midY(points);
      this.samples = [];
      this.track(this.twoDownX, this.twoDownY);
    }
  }

  /** 手指移动；points 是屏幕上所有的手指，第一根是单指操作跟的那根 */
  move(points: StagePoint[]): void {
    if (points.length === 0) return;
    const two = points.length >= 2;
    if (this.mode === 'two' && two) {
      this.decideTwo(points);
    }
    if (this.mode === 'pinch' && two) {
      const mx = midX(points);
      const my = midY(points);
      this.vp.panBy(mx - this.pinchMidX, my - this.pinchMidY);
      this.pinchMidX = mx;
      this.pinchMidY = my;
      this.vp.zoomAt(mx, my, this.pinchStartZoom * distance(points) / this.pinchStartDistance);
      this.listener.onViewportChanged();
    } else if (this.mode === 'twoScroll' && two) {
      // 和单指一样，第一下连起手那段位移一起算
      const mx = midX(points);
      const my = midY(points);
      this.track(mx, my);
      this.emitScroll(this.downPoint, this.verticalAxis, mx - this.lastX, my - this.lastY);
      this.lastX = mx;
      this.lastY = my;
    } else if (this.mode === 'armed' || this.mode === 'drag') {
      this.moveDrag(points[0]);
    } else {
      this.moveOne(points[0]);
    }
  }

  /** 抬起一根手指；remaining 是抬起后还按着几根 */
  up(remaining: number): void {
    if (remaining > 0) {
      this.pointerUp();
      return;
    }
    this.cancelLongPress();
    if (this.mode === 'tap') {
      this.handleTap();
    } else if (this.mode === 'armed') {
      if (this.downPoint !== null) this.listener.onLongPress(this.downPoint);
    } else if (this.mode === 'drag') {
      this.endDrag();
    } else if (this.mode === 'scroll') {
      const v = this.releaseVelocity();
      if (Math.abs(this.verticalAxis ? v.vy : v.vx) > StageGesture.MIN_FLING_VELOCITY) this.startFling('scroll', v);
    } else if (this.mode === 'pan') {
      const v = this.releaseVelocity();
      if (Math.hypot(v.vx, v.vy) > StageGesture.MIN_FLING_VELOCITY) this.startFling('pan', v);
    }
    this.endGesture();
  }

  /** 系统打断了手势：不点、不起惯性；拖到一半的也要松开，不然电脑上左键一直按着 */
  cancel(): void {
    this.cancelLongPress();
    if (this.mode === 'drag') this.endDrag();
    this.endGesture();
  }

  /** 画面区要销毁了：收尾手势，停掉惯性 */
  dispose(): void {
    this.cancel();
    this.stopFling();
  }

  private stopFling(): void {
    if (this.flingHandle !== null) {
      this.timers.cancel(this.flingHandle);
      this.flingHandle = null;
    }
    this.flingKind = 'none';
    this.flingVX = 0;
    this.flingVY = 0;
  }

  // ------------------------------------------------------------------ 单指

  private onLongPressTime(): void {
    if (this.mode !== 'tap') return;
    const p = this.downPoint;
    if (p === null) return;
    this.listener.onLongPressFeedback();
    if (this.dragEnabled) {
      // 先不点右键：拖了就是按住左键拖，没拖松手才是右键
      this.mode = 'armed';
      return;
    }
    this.mode = 'done';
    this.listener.onLongPress(p);
  }

  private moveOne(p: StagePoint): void {
    if (this.mode === 'tap' && Math.hypot(p.x - this.downX, p.y - this.downY) > this.touchSlop) {
      this.cancelLongPress();
      if (this.vp.canPan) {
        // 放大后单指只挪画面，去找要点的地方；滚动电脑内容用双指
        this.mode = 'pan';
      } else {
        this.mode = 'scroll';
        // 起手时锁定方向：横向位移超过纵向两倍才算横向滚动
        this.verticalAxis = Math.abs(p.x - this.downX) <= Math.abs(p.y - this.downY) * 2;
        // 在黑边上按下的也能滚（横屏时两边的黑边很宽），落点改到画面区正中间
        this.downPoint = this.vp.scrollPoint(this.downX, this.downY);
      }
    }
    if (this.mode !== 'scroll' && this.mode !== 'pan') return;
    this.track(p.x, p.y);
    // 第一下连起手那段位移一起算（lastX、lastY 还停在按下的位置），手指和内容不脱节
    if (this.mode === 'scroll') {
      this.emitScroll(this.downPoint, this.verticalAxis, p.x - this.lastX, p.y - this.lastY);
    } else {
      this.vp.panBy(p.x - this.lastX, p.y - this.lastY);
      this.listener.onViewportChanged();
    }
    this.lastX = p.x;
    this.lastY = p.y;
  }

  private moveDrag(p: StagePoint): void {
    if (this.mode === 'armed' && Math.hypot(p.x - this.downX, p.y - this.downY) > this.touchSlop) {
      this.mode = 'drag';
      if (this.downPoint !== null) this.listener.onDragStart(this.downPoint);
    }
    if (this.mode !== 'drag') return;
    const r = this.vp.toRemote(p.x, p.y, true);
    if (r !== null) {
      this.dragPoint = r;
      this.listener.onDragMove(r);
    }
  }

  private endDrag(): void {
    const p = this.dragPoint ?? this.downPoint;
    this.dragPoint = null;
    if (p !== null) this.listener.onDragEnd(p);
  }

  private handleTap(): void {
    let p = this.downPoint;
    if (p === null) return;
    const now = this.now();
    // 连续两次轻点落在差不多的位置时，用同一个远程坐标，让电脑能认出双击
    const prev = this.lastTapPoint;
    if (prev !== null && now - this.lastTapAt < StageGesture.DOUBLE_TAP_MS &&
      Math.hypot(this.downX - this.lastTapX, this.downY - this.lastTapY) < this.doubleTapSlop) {
      p = prev;
    }
    this.lastTapAt = now;
    this.lastTapX = this.downX;
    this.lastTapY = this.downY;
    this.lastTapPoint = p;
    this.listener.onTap(p);
  }

  // ------------------------------------------------------------------ 双指

  /** 两指距离变化先超过容差是缩放，中点移动先超过是拖动 */
  private decideTwo(points: StagePoint[]): void {
    const mx = midX(points);
    const my = midY(points);
    const spread = Math.abs(distance(points) - this.pinchStartDistance);
    const moved = Math.hypot(mx - this.twoDownX, my - this.twoDownY);
    if (spread > this.touchSlop && spread >= moved) {
      // 从这一刻起算，画面不会跳一下
      this.mode = 'pinch';
      this.pinchStartDistance = distance(points);
      this.pinchStartZoom = this.vp.zoom;
      this.pinchMidX = mx;
      this.pinchMidY = my;
    } else if (moved > this.touchSlop) {
      this.mode = 'twoScroll';
      this.verticalAxis = Math.abs(mx - this.twoDownX) <= Math.abs(my - this.twoDownY) * 2;
      // 滚动落点是两指放下时的中点；落在黑边上就改到画面区正中间
      this.downPoint = this.vp.scrollPoint(this.twoDownX, this.twoDownY);
      this.lastX = this.twoDownX;
      this.lastY = this.twoDownY;
    }
  }

  /** 双指操作中抬起一指后，剩下那指不再触发任何操作，直到全部抬起 */
  private pointerUp(): void {
    if (this.mode === 'twoScroll') {
      // 速度按两指中点的移动算
      const v = this.releaseVelocity();
      if (Math.abs(this.verticalAxis ? v.vy : v.vx) > StageGesture.MIN_FLING_VELOCITY) this.startFling('scroll', v);
      this.mode = 'done';
    } else if (this.mode === 'two' || this.mode === 'pinch') {
      this.mode = 'done';
    }
  }

  // ------------------------------------------------------------------ 滚动、速度、惯性

  /** 屏幕上的手指位移换算成远程滚动量；手指向下拖，内容跟着向下（向上滚） */
  private emitScroll(p: RemotePoint | null, vertical: boolean, dxScreen: number, dyScreen: number): void {
    if (p === null) return;
    const k = this.vp.remotePerScreenPx;
    if (vertical) {
      if (dyScreen !== 0) this.listener.onScroll(p, 0, dyScreen * k);
    } else if (dxScreen !== 0) {
      this.listener.onScroll(p, -dxScreen * k, 0);
    }
  }

  /** 记下最近一段的位置，抬手时算速度 */
  private track(x: number, y: number): void {
    const t = this.now();
    this.samples.push({ t, x, y });
    while (this.samples.length > 2 && t - this.samples[0].t > StageGesture.VELOCITY_WINDOW_MS) {
      this.samples.shift();
    }
  }

  private releaseVelocity(): Velocity {
    const s = this.samples;
    const none: Velocity = { vx: 0, vy: 0 };
    if (s.length < 2) return none;
    const last = s[s.length - 1];
    if (this.now() - last.t > StageGesture.VELOCITY_STALE_MS) return none;
    const first = s[0];
    const dt = (last.t - first.t) / 1000;
    if (dt <= 0) return none;
    return { vx: clampFling((last.x - first.x) / dt), vy: clampFling((last.y - first.y) / dt) };
  }

  private startFling(kind: FlingKind, v: Velocity): void {
    this.stopFling();
    this.flingKind = kind;
    this.flingVX = v.vx;
    this.flingVY = v.vy;
    this.flingLast = this.now();
    this.flingPoint = this.downPoint;
    this.flingVertical = this.verticalAxis;
    this.scheduleFling();
  }

  private scheduleFling(): void {
    this.flingHandle = this.timers.schedule(() => {
      this.flingHandle = null;
      this.flingFrame();
    }, StageGesture.FLING_FRAME_MS);
  }

  private flingFrame(): void {
    const now = this.now();
    const dt = (now - this.flingLast) / 1000;
    this.flingLast = now;
    if (dt > 0) {
      const decay = Math.exp(-dt / StageGesture.FLING_TIME_CONSTANT_S);
      this.flingVX *= decay;
      this.flingVY *= decay;
      if (this.flingKind === 'scroll') {
        if (Math.abs(this.flingVertical ? this.flingVY : this.flingVX) < StageGesture.FLING_STOP_VELOCITY) {
          this.stopFling();
          return;
        }
        this.emitScroll(this.flingPoint, this.flingVertical, this.flingVX * dt, this.flingVY * dt);
      } else {
        if (Math.hypot(this.flingVX, this.flingVY) < StageGesture.FLING_STOP_VELOCITY) {
          this.stopFling();
          return;
        }
        const x = this.vp.panX;
        const y = this.vp.panY;
        this.vp.panBy(this.flingVX * dt, this.flingVY * dt);
        this.listener.onViewportChanged();
        // 撞到边上的方向就停
        if (this.vp.panX === x) this.flingVX = 0;
        if (this.vp.panY === y) this.flingVY = 0;
        if (this.flingVX === 0 && this.flingVY === 0) {
          this.stopFling();
          return;
        }
      }
    }
    this.scheduleFling();
  }

  private cancelLongPress(): void {
    if (this.longPressHandle !== null) {
      this.timers.cancel(this.longPressHandle);
      this.longPressHandle = null;
    }
  }

  private endGesture(): void {
    this.mode = 'idle';
    this.samples = [];
  }
}
