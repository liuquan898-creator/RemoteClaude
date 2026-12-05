'use strict';
/**
 * 触摸滚动（协议文档 4.11）：把手机上手指的拖动，变成电脑上一根注入的手指在会话窗口上拖。
 *
 * 为什么不用滚轮：Claude 收到滚轮会放一段平滑滚动动画，内容比输入晚约 165 毫秒才跟上；触摸拖动只晚约 33 毫秒，
 * 而且一比一跟手，松手后的惯性由 Claude 自己按手指速度算（docs/05 的 2.58）。
 *
 * 几个实测出来的约束，下面的做法都是冲着它们来的：
 *   - Claude 按注入的时刻算手指速度，点挤在一起到（网络抖动）惯性就差出一倍：所以不是收到就注入，而是把手机上的轨迹
 *     （带手机的时间）整体推迟一小段，按固定节拍在轨迹上插值注入（回放）。
 *   - 推迟要够插值：回放到的时刻后面那个点得已经到了，否则只能停在最新的点上等，等它到了再一下跳过去，走成台阶，
 *     惯性一样忽大忽小。所以推迟 = 最近各点"离上一个点隔了多久 + 晚到了多久"里最大的那个，再加一点余量。
 *   - 节拍要稳在 16 毫秒左右，31 毫秒一次惯性明显变小：回放期间把定时器精度调到 1 毫秒（highRes）。
 *   - 惯性主要看抬起前最后一小段的速度：甩的时候，最后一步要在轨迹到达松手位置的那一刻注入，紧接着抬起。按节拍走的话
 *     最后一步只走了一截却占了整整一拍，看着像减速，惯性能差出将近一倍（端到端实测）。
 *   - 拖完停 64 毫秒再抬起 Claude 照样会甩，停 100 毫秒才不甩：不甩的抬手原地停够 100 毫秒。
 *   - 触点不到 1 秒不报告就被系统取消，取消的触点可能被当成点击：按着不动时每 100 毫秒原地报告一次。
 *   - 抬起的位置必须和最后一次移动的一样，否则系统报错、触点抬不起来。
 *   - 一放下就要拖出触摸容差，否则可能被当成点击、长按；Claude 起步时吃掉约 15 像素（Chromium 的触摸容差 15 DIP），
 *     内容会一直比手指少走这一段：放下后在拖动方向上多挪 16 像素（按 96 DPI，端到端实测内容和手指差不到 2 像素）。
 *
 * 同一时间只有一根手指（系统的触摸注入在这个进程里只初始化了一个触点）。
 *
 * 不依赖 Electron 和 koffi：注入、时钟、定时器都由调用方传入，测试里换成假的。
 */

const TICK_MS = 15; // 1 毫秒精度下约 15 毫秒一次（默认精度下也是 15.6）
const DELAY_START_MS = 36; // 刚开始、到达的点还少时的推迟（按 16 毫秒一个点、抖动 20 毫秒估）
const DELAY_MIN_MS = 12;
const DELAY_MAX_MS = 80;
const DELAY_MARGIN_MS = 2;
const CLOCK_WINDOW_MS = 10000; // 看最近多久的到达早晚
const CLOCK_WARMUP = 30; // 到达的点少于这么多时，推迟不低于起步值
const CLOCK_FORGET_MS = 10 * 60 * 1000; // 多久没动静的控制端，丢掉它的记录
const HOLD_STILL_MS = 100; // 不甩的抬手：原地停这么久再抬
const KEEPALIVE_MS = 100; // 按着不动时多久原地报告一次
const IDLE_END_MS = 15000; // 这么久没有新事件当作松手
const SETTLE_WAIT_MS = 300; // 别的输入最多等拖动结束这么久
const SLOP_PX = 16; // 96 DPI 下起步多挪的像素
const TAP_HOLD_MS = 30; // 轻点按下到抬起
const GAP_MS = 50; // 相邻两个点隔得比这久：中间多半是手指停着、手机没报告
const GAP_STEP_MS = 16; // 这时当作最后这么久才挪过去

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

/**
 * @param {object} o
 * @param {(kind: 'down'|'move'|'up', pt: {x:number,y:number}) => number} o.inject 成功返回 0
 * @param {() => {left:number,top:number,right:number,bottom:number}} o.screen 能注入的范围（物理像素，含边）
 * @param {() => number} [o.now] 毫秒
 * @param {(fn: () => void, ms: number) => any} [o.every]
 * @param {(h: any) => void} [o.stop]
 * @param {(ms: number) => Promise<void>} [o.sleep]
 * @param {(fn: () => void, ms: number) => any} [o.after] 一次性定时器
 * @param {(h: any) => void} [o.cancel]
 * @param {(on: boolean) => void} [o.highRes]
 * @param {() => void} [o.onInject] 每次注入后调用（被控端据此分辨"这下是不是自己注入的"）
 * @param {(msg: string) => void} [o.log]
 */
function createTouchPan(o) {
  const now = o.now || (() => Number(process.hrtime.bigint()) / 1e6);
  const every = o.every || ((fn, ms) => setInterval(fn, ms));
  const stop = o.stop || ((h) => clearInterval(h));
  const after = o.after || ((fn, ms) => setTimeout(fn, ms));
  const cancel = o.cancel || ((h) => clearTimeout(h));
  const sleep = o.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const highRes = o.highRes || (() => {});
  const onInject = o.onInject || (() => {});
  const log = o.log || (() => {});

  /** 每个控制端的到达记录：hist [{ at, off, gap }]，off = 到达时刻 - 手机时间，gap = 和同一次拖动里上一个点隔了多久（手机时间） */
  const clocks = new Map();
  /** 正在进行（或等着放下）的那次拖动，同一时间最多一个 */
  let pan = null;
  let nextId = 1;
  let timer = null;
  const waiters = [];

  // ------------------------------------------------------------ 到达早晚

  function arrive(viewerId, ts, gap) {
    const at = now();
    let c = clocks.get(viewerId);
    if (!c) {
      c = { hist: [], lastAt: at };
      clocks.set(viewerId, c);
    }
    c.lastAt = at;
    // 隔得太久的（手指停着没报告）回放时只用最后 16 毫秒插值（positionAt），按 16 毫秒算
    c.hist.push({ at, off: at - ts, gap: gap > GAP_MS ? GAP_STEP_MS : gap });
    while (c.hist.length && c.hist[0].at < at - CLOCK_WINDOW_MS) c.hist.shift();
    return c;
  }

  function minOff(c) {
    let m = Infinity;
    for (const h of c.hist) if (h.off < m) m = h.off;
    return m;
  }

  /**
   * 按最近的到达定推迟：回放到某个点前面那一段时，这个点得已经到了，也就是推迟不少于"它离上一个点的间隔 + 它晚到的量"
   * （晚到的量 = 它的 off 比最早到的那个多出多少）。取最近各点里最大的，加 2 毫秒余量，夹在 12～80 毫秒
   */
  function delayFor(c) {
    const lo = minOff(c);
    let need = 0;
    for (const h of c.hist) need = Math.max(need, h.gap + h.off - lo);
    let d = need + DELAY_MARGIN_MS;
    if (c.hist.length < CLOCK_WARMUP) d = Math.max(d, DELAY_START_MS);
    return Math.min(DELAY_MAX_MS, Math.max(DELAY_MIN_MS, d));
  }

  function forgetIdleClocks() {
    const t = now();
    for (const [id, c] of clocks) if (t - c.lastAt > CLOCK_FORGET_MS && (!pan || pan.viewerId !== id)) clocks.delete(id);
  }

  // ------------------------------------------------------------ 轨迹

  /**
   * 手机时间 p 时手指的位置（相对坐标）：前后两个点之间线性插值，早于第一个点取第一个，晚于最后一个取最后一个。
   * 有的手机手指按着不动时不报告，再动时新的点和上一个隔得很久：这时当作手指一直停在上一个点、最后 16 毫秒才挪过去，
   * 不把这一下的位移摊到整段停顿上（摊开的话内容会在停着的那段时间里慢慢蹭）
   */
  function positionAt(samples, p) {
    const first = samples[0];
    const last = samples[samples.length - 1];
    if (p <= first.ts) return first;
    if (p >= last.ts) return last;
    for (let i = 1; i < samples.length; i++) {
      const b = samples[i];
      if (b.ts < p) continue;
      const a = samples[i - 1];
      if (b.ts === a.ts) return b;
      const from = b.ts - a.ts > GAP_MS ? b.ts - GAP_STEP_MS : a.ts;
      if (p <= from) return a;
      const k = (p - from) / (b.ts - from);
      return { ts: p, x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k };
    }
    return last;
  }

  function clampScreen(pt) {
    const s = o.screen();
    return {
      x: Math.round(Math.min(s.right, Math.max(s.left, pt.x))),
      y: Math.round(Math.min(s.bottom, Math.max(s.top, pt.y))),
    };
  }

  /** 相对坐标 -> 屏幕物理像素（不夹在窗口里，拖出画面时照样换算） */
  function toScreen(b, x, y) {
    return { x: b.left + x * (b.width - 1), y: b.top + y * (b.height - 1) };
  }

  // ------------------------------------------------------------ 注入

  function put(kind, pt) {
    const err = o.inject(kind, pt);
    onInject();
    if (err) {
      log(`注入触摸${kind === 'down' ? '按下' : kind === 'up' ? '抬起' : '移动'}失败（${err}）`);
      return false;
    }
    if (pan) {
      pan.last = pt;
      pan.lastInjectAt = now();
    }
    return true;
  }

  function startTimer() {
    if (timer) return;
    highRes(true);
    timer = every(tick, TICK_MS);
  }

  function stopTimer() {
    if (!timer) return;
    stop(timer);
    timer = null;
    highRes(false);
  }

  /** 结束当前这次拖动：放下了的就在最后的位置抬起 */
  function finish() {
    const p = pan;
    if (!p) return;
    if (p.state === 'active' && p.last) {
      const err = o.inject('up', p.last);
      onInject();
      if (err) log(`注入触摸抬起失败（${err}）`);
    }
    if (p.finalTimer) cancel(p.finalTimer);
    pan = null;
    stopTimer();
    while (waiters.length) waiters.shift()();
  }

  /** 回放到哪个手机时间到达最后的位置：末尾连着几个点位置一样时，取其中最早的那个 */
  function finalTs(samples) {
    const fin = samples[samples.length - 1];
    let i = samples.length - 1;
    while (i > 0 && samples[i - 1].x === fin.x && samples[i - 1].y === fin.y) i--;
    return samples[i].ts;
  }

  /** 屏幕上要注入的位置 */
  function targetOf(p, pos) {
    const s = toScreen(p.bounds, pos.x, pos.y);
    return clampScreen({ x: s.x + p.bias.x, y: s.y + p.bias.y });
  }

  /** 甩的最后一步：注入松手的位置，紧接着抬起 */
  function finalStep(p) {
    if (pan !== p) return;
    p.finalTimer = null;
    const target = targetOf(p, p.samples[p.samples.length - 1]);
    if ((!p.last || target.x !== p.last.x || target.y !== p.last.y) && !put('move', target)) return finish();
    finish();
  }

  function tick() {
    const p = pan;
    if (!p || p.state !== 'active') return;
    const t = now();
    const c = clocks.get(p.viewerId);
    const play = t - (c ? minOff(c) : 0) - p.delay;
    const pos = positionAt(p.samples, play);
    const target = targetOf(p, pos);
    const moved = !p.last || target.x !== p.last.x || target.y !== p.last.y;

    if (!p.end && t - p.lastSampleAt > IDLE_END_MS) {
      log('触摸拖动太久没有新事件，当作松手');
      p.end = { ts: p.samples[p.samples.length - 1].ts, fling: false };
    }
    // 甩：已经回放到松手的位置就抬起，不再等到松手的时刻（pe 往往只比最后一个点晚几毫秒，多等的一拍会让抬起
    // 有时紧跟最后一次移动、有时隔 15 毫秒，惯性跟着忽大忽小）
    const fin = p.end && p.samples[p.samples.length - 1];
    const ending = p.end && (play >= p.end.ts || (p.end.fling && pos.x === fin.x && pos.y === fin.y));

    if (moved) {
      if (!put('move', target)) return finish();
      p.lastMoveAt = t;
    }
    if (ending && (p.end.fling || t - p.lastMoveAt >= HOLD_STILL_MS)) return finish();
    // 甩：下一拍之前就会到松手的位置，在到的那一刻注入最后一步并抬起
    if (p.end && p.end.fling && !p.finalTimer) {
      const left = finalTs(p.samples) - play;
      if (left > 0 && left < TICK_MS) p.finalTimer = after(() => finalStep(p), left);
    }
    if (!moved && t - p.lastInjectAt >= KEEPALIVE_MS && !put('move', p.last)) return finish();
  }

  // ------------------------------------------------------------ 对外

  /**
   * 收到 ps：先记下（放下触点要等调用方把窗口切到前台、核对完落点再 activate）。
   * 之前那根手指还没抬起的，马上抬起。返回这次拖动的编号（activate、drop 要用），没收下返回 0
   */
  function begin(viewerId, ev) {
    if (!ev || ![ev.x0, ev.y0, ev.x, ev.y, ev.ts].every(isNum)) return 0;
    finish();
    forgetIdleClocks();
    const c = arrive(viewerId, ev.ts, 0);
    const t = now();
    pan = {
      id: nextId++,
      viewerId,
      state: 'pending',
      samples: [{ ts: ev.ts, x: ev.x, y: ev.y }],
      down: { x: ev.x0, y: ev.y0 },
      delay: delayFor(c),
      end: null,
      last: null,
      lastInjectAt: t,
      lastMoveAt: t,
      lastSampleAt: t,
      bias: { x: 0, y: 0 },
      bounds: null,
      finalTimer: null,
    };
    return pan.id;
  }

  /** 收到 pm、pe：接到这个控制端正在进行的拖动后面，不是它的就丢掉 */
  function sample(viewerId, ev) {
    const p = pan;
    if (!p || p.viewerId !== viewerId || p.end || !ev || !isNum(ev.ts) || !isNum(ev.x) || !isNum(ev.y)) return false;
    const prev = p.samples[p.samples.length - 1];
    // 手机时间不会倒退；真倒退了（换了时钟）按上一个点的时间算，不让回放往回跳
    const ts = Math.max(ev.ts, prev.ts);
    arrive(viewerId, ev.ts, ts - prev.ts);
    p.samples.push({ ts, x: ev.x, y: ev.y });
    p.lastSampleAt = now();
    if (ev.t === 'pe') p.end = { ts, fling: ev.fling === true };
    return true;
  }

  /**
   * 窗口切好了前台、按下的位置核对过：放下第 id 次拖动的触点，开始回放。downPt 是按下位置的屏幕坐标，bounds 是
   * 窗口的范围，dpi 是窗口的 DPI。返回 null，或者失败的原因（'gone' 这次拖动已经没了、被后来的顶掉了，'failed' 注入失败）
   */
  function activate(id, { downPt, bounds, dpi = 96 }) {
    const p = pan;
    if (!p || p.id !== id || p.state !== 'pending') return 'gone';
    p.bounds = bounds;
    const first = p.samples[0];
    const cur = toScreen(bounds, first.x, first.y);
    const dx = cur.x - downPt.x;
    const dy = cur.y - downPt.y;
    const len = Math.hypot(dx, dy);
    const slop = (SLOP_PX * dpi) / 96;
    p.bias = len > 0 ? { x: (dx / len) * slop, y: (dy / len) * slop } : { x: 0, y: slop };
    const start = clampScreen(downPt);
    if (!put('down', start)) {
      pan = null;
      return 'failed';
    }
    p.state = 'active';
    p.lastMoveAt = now();
    startTimer();
    tick(); // 马上挪出触摸容差，不等下一拍
    return null;
  }

  /** 第 id 次拖动没能放下触点（窗口切不到前台、落点被挡）：丢掉它，后面的 pm、pe 也不要了 */
  function drop(id) {
    if (pan && pan.id === id) finish();
  }

  /** 控制端断开、换画面：它的手指马上抬起 */
  function release(viewerId) {
    if (pan && pan.viewerId === viewerId) finish();
  }

  function releaseAll() {
    finish();
  }

  /** 这个控制端的拖动结束（抬起）后再往下走；最多等 300 毫秒，到时还没结束就马上抬起 */
  async function settled(viewerId) {
    if (!pan || pan.viewerId !== viewerId) return;
    if (pan.state !== 'active') return finish();
    let done = false;
    const wait = new Promise((r) => waiters.push(() => ((done = true), r())));
    await Promise.race([wait, sleep(SETTLE_WAIT_MS)]);
    if (!done && pan && pan.viewerId === viewerId) finish();
  }

  /** 触摸轻点（pt）：先结束正在进行的拖动，按下、停一下、在原地抬起。返回是否成功 */
  async function tap(pt) {
    finish();
    const at = clampScreen(pt);
    const err = o.inject('down', at);
    onInject();
    if (err) {
      log(`注入触摸轻点失败（${err}）`);
      return false;
    }
    await sleep(TAP_HOLD_MS);
    const err2 = o.inject('up', at);
    onInject();
    if (err2) log(`注入触摸轻点抬起失败（${err2}）`);
    return !err2;
  }

  return {
    begin,
    sample,
    activate,
    drop,
    release,
    releaseAll,
    settled,
    tap,
    /** 测试用：现在的状态 */
    _state: () => ({ pan, clocks, timer }),
  };
}

module.exports = {
  createTouchPan,
  TICK_MS,
  DELAY_START_MS,
  DELAY_MIN_MS,
  DELAY_MAX_MS,
  HOLD_STILL_MS,
  KEEPALIVE_MS,
  IDLE_END_MS,
  SETTLE_WAIT_MS,
  SLOP_PX,
  TAP_HOLD_MS,
};
