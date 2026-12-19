'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const { EventEmitter } = require('node:events');
const { bounds, createLayout } = require('../sessions/codex-layout');
const { rect, mapPoint, stop } = require('../sessions/codex-view');

test('窗口收窄后先等待新裁剪，旧画面不能点击新位置，松键及字号键仍可发送', async (t) => {
  const { focus, input } = require('../sessions/codex-view');
  const saved = new Map();
  const writes = [];
  let feed;
  const fake = {
    MediaStreamTrackProcessor: class {
      readable = { getReader: () => ({ read: () => new Promise((resolve) => { feed = resolve; }), cancel: async () => {} }) };
    },
    MediaStreamTrackGenerator: class {
      writable = { getWriter: () => ({ write: async (frame) => writes.push(frame.displayWidth), close: async () => {} }) };
      stop() {}
    },
    MediaStream: class {
      constructor(tracks) { this.getTracks = this.getVideoTracks = () => tracks; }
    },
    VideoFrame: class {
      constructor(_, dimensions) { this.displayWidth = dimensions.displayWidth; }
      close() {}
    },
  };
  for (const [k, v] of Object.entries(fake)) {
    saved.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
    globalThis[k] = v;
  }
  const stream = focus(new fake.MediaStream([{ stop() {} }]), async () => box, () => {});
  t.after(() => {
    stop(stream);
    for (const [k, v] of saved) {
      if (v) Object.defineProperty(globalThis, k, v);
      else delete globalThis[k];
    }
  });
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  await tick();
  feed({ value: { displayWidth: 2560, displayHeight: 1380, close() {} } });
  await tick();
  assert.deepEqual(writes, [990]);
  feed({ value: { displayWidth: 1300, displayHeight: 1380, close() {} } });
  await tick();
  assert.deepEqual(writes, [990]);
  assert.equal(input(stream, { t: 'pt', x: 0.5, y: 0.5 }), null);
  assert.equal(input(stream, { t: 'u', b: 0 }).t, 'u');
  assert.equal(input(stream, { t: 'k', k: '=', font: true, m: 1 }).k, '=');
});

const frame = { width: 2560, height: 1380, left: 6400, top: 0 };
const ui = [7372, 8292, 6704, 102, 8960, 1380, 6400, 0, 2560, 1380];
const box = bounds(ui, frame, 120);

test('高 DPI 下按偏离窗口正中的输入栏裁剪，包含底部，偶数像素对齐', () => {
  assert.deepEqual(box, { left: 937, right: 1927, top: 94, bottom: 1380, width: 2560, height: 1380 });
  assert.deepEqual(rect(box, 2560, 1380), { x: 936, y: 94, width: 990, height: 1286, frameWidth: 2560, frameHeight: 1380 });
  assert.equal(rect(box, 1920, 1080), null);
  assert.equal(rect(null, 2560, 1380), null);
  assert.equal(bounds([], frame, 120), null);
  assert.equal(bounds(ui, { ...frame, width: 1920 }, 120), null);
  assert.equal(bounds([...ui.slice(0, -1), 0], frame, 120), null);
  assert.equal(bounds([0, 300, 200, 0, 500, 400, 0, 0, 500, 400], { left: 0, top: 0, width: 500, height: 400 }, 96), null);
  assert.deepEqual(bounds([-480, -40, -490, 80, -30, 900, -500, 0, 500, 900], { left: -500, top: 0, width: 500, height: 900 }, 96),
    { left: 10, right: 470, top: 74, bottom: 900, width: 500, height: 900 });
});

test('主屏 125% 到副屏 150%：按 UIA 窗口原点换算实际画面，保留完整输入框和两侧边距', () => {
  const measured = [3852, 4773, 2864, -131, 5760, 1507, 2560, -234, 3200, 1740];
  const actual = { left: 2560, top: -234, width: 3840, height: 2088 };
  const region = bounds(measured, actual, 144);
  assert.deepEqual(region, { left: 1508, right: 2698, top: 115, bottom: 2088, width: 3840, height: 2088 });
  const r = rect(region, 3840, 2088);
  assert.deepEqual(r, { x: 1508, y: 114, width: 1190, height: 1974, frameWidth: 3840, frameHeight: 2088 });
  const center = mapPoint(r, { t: 'pt', x: 0.5, y: 1 });
  assert.equal(Math.round(center.x * 3839), 2103);
  assert.equal(Math.round(center.y * 2087), 2087);
  // 即使两个 API 中多屏虚拟桌面的原点也不同，也只使用各自的窗口相对坐标。
  assert.deepEqual(bounds(measured, { ...actual, left: -3840, top: 0 }, 144), region);
});

test('UIA 尺寸比采集画面大时，也只按实际比例裁剪，允许边界舍入误差', () => {
  const measured = [-3200, -2000, -3400, 120, 0, 2088, -3840, 0, 3840, 2088];
  const actual = { left: -3200, top: 0, width: 3200, height: 1740 };
  assert.deepEqual(bounds(measured, actual, 120),
    { left: 498, right: 1568, top: 92, bottom: 1740, width: 3200, height: 1740 });
  assert.equal(bounds(measured.slice(0, 6), actual, 120), null);
});

test('坐标跟随实际画面，轻点、滚动和拖动起点都落在原窗口的同一像素', () => {
  const r = rect(box, 2560, 1380);
  const ev = { t: 'ps', ts: 100, x0: 0, y0: 0, x: 1, y: 1 };
  assert.deepEqual(mapPoint(r, ev), { t: 'ps', ts: 100, x0: 936 / 2559, y0: 94 / 1379, x: 1925 / 2559, y: 1 });
  for (const t of ['pt', 'pm', 'pe', 'd', 'u', 'w']) {
    const mapped = mapPoint(r, { t, x: 0.5, y: 0.5, dy: -120 });
    assert.equal(Math.round(mapped.x * 2559), 1431);
    assert.equal(Math.round(mapped.y * 1379), 737);
    assert.equal(mapped.dy, -120);
  }
  assert.equal(mapPoint(null, ev), ev);
  assert.doesNotThrow(() => stop(null));
});

test('只探测已授权 Codex 窗口，共享探测，关闭期间取消未完成请求', async (t) => {
  const procs = [];
  const layout = createLayout({
    native: { frameBounds: () => frame, windowDpi: () => 120 },
    accepts: (h) => h === 1 || h === 2,
    launch(exe, args, opt) {
      assert.equal(opt.windowsHide, true);
      const p = new EventEmitter();
      p.stdout = new PassThrough();
      p.kill = () => { p.killed = true; p.stdout.end(); };
      procs.push(p);
      return p;
    },
  });
  t.after(() => layout.close());
  assert.equal(layout.current(1), null);
  assert.equal(layout.current(99), null);
  assert.equal(procs.length, 0);
  assert.equal(await layout.get(99), null);
  const one = layout.get(1), again = layout.get(1);
  assert.equal(layout.current(1), null);
  assert.equal(procs.length, 1);
  procs[0].stdout.write(JSON.stringify(ui) + '\r\n');
  assert.deepEqual(await one, box);
  assert.deepEqual(await again, box);
  assert.deepEqual(layout.current(1), { box, areaLeft: 304, areaRight: 2560 });
  assert.deepEqual(await layout.get(1, 1200), { ...box, left: 832, right: 2032 });
  assert.deepEqual(await layout.get(1, 1199), { ...box, left: 832, right: 2032 });
  assert.deepEqual(await layout.get(1, 800), box);
  assert.deepEqual(await layout.get(1, Infinity), box);
  assert.deepEqual(await layout.get(1, 2560), { ...box, left: 304, right: 2560 });
  assert.deepEqual(layout.current(1).box, box);
  procs[0].stdout.write('[]\n');
  assert.equal(layout.current(1), null);
  assert.equal(await layout.get(1), null);
  const wait = layout.get(2);
  layout.close();
  assert.equal(await wait, null);
  assert.equal(procs.length, 2);
  assert.ok(procs.every((p) => p.killed));
});

test('缓存按窗口尺寸和 DPI 校验，缩小时留白受左右栏约束，不能切掉正文', async (t) => {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.kill = () => child.stdout.end();
  let b = { left: 2560, top: -234, width: 3840, height: 2088 };
  let dpi = 144, allowed = true;
  const layout = createLayout({
    native: { frameBounds: () => b, windowDpi: () => dpi },
    accepts: () => allowed,
    launch: () => child,
  });
  t.after(() => layout.close());
  const emit = (left, right) => child.stdout.write(JSON.stringify([left, right, 2864, -131, 5500, 1507, 2560, -234, 3200, 1740]) + '\n');
  const ready = layout.get(2);
  emit(2900, 3820);
  const initial = await ready;
  assert.deepEqual(layout.current(2), { box: initial, areaLeft: 365, areaRight: 3528 });
  assert.equal(initial.left, 366);
  assert.deepEqual(await layout.get(2, 1400), { ...initial, left: 365, right: 1765 });
  emit(4530, 5460);
  const right = layout.current(2).box;
  assert.equal(right.right, 3522);
  assert.deepEqual(await layout.get(2, 1400), { ...right, left: 2128, right: 3528 });
  assert.deepEqual(await layout.get(2, 9999), { ...right, left: 365, right: 3528 });
  right.left = 0;
  assert.notEqual(layout.current(2).box.left, 0);
  dpi = 120;
  assert.equal(layout.current(2), null);
  dpi = 144;
  b = { ...b, width: 3200, height: 1740 };
  assert.equal(layout.current(2), null);
  assert.equal(await layout.get(2, 1400), null);
  emit(4530, 5460);
  assert.equal(layout.current(2).areaLeft, 304);
  allowed = false;
  assert.equal(layout.current(2), null);
  allowed = true;
  child.stdout.write('invalid\n');
  assert.equal(layout.current(2), null);
  layout.close();
  assert.equal(layout.current(2), null);
});
