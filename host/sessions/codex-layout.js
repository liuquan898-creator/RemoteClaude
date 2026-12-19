'use strict';
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const path = require('node:path');

const script = path.join(__dirname, 'codex-layout.ps1').replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
const shell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

// 跨屏时 UIA 内的坐标可能仍按主屏 DPI 返回。先减去同一次测量的 UIA 根窗口原点，
// 再映射到 DWM 的窗口物理像素。不能缩放屏幕绝对坐标，也不能只用当前显示器的 DPI。
function measuredBounds(raw, b, dpi) {
  if (!b || !Number.isSafeInteger(b.width) || !Number.isSafeInteger(b.height) || !Number.isFinite(dpi) || dpi <= 0 ||
      !Array.isArray(raw) || raw.length !== 10 || !raw.every(Number.isSafeInteger)) return null;
  const [left, right, x, y, endX, endY, ox, oy, width, height] = raw;
  if (width <= 0 || height <= 0 || b.width <= 0 || b.height <= 0) return null;
  if (right - left < 200 || endY - y < 160 || left < x || right > endX ||
      x < ox - 8 || y < oy - 8 || endX > ox + width + 8 || endY > oy + height + 8) return null;
  const sx = b.width / width, sy = b.height / height;
  // 同一窗口的水平、垂直缩放应相近，差距过大说明正在调整大小，等下一次测量。
  if (Math.abs(sx - sy) > 0.05 * Math.max(sx, sy)) return null;
  const px = (n) => Math.round((n - ox) * sx);
  const py = (n) => Math.round((n - oy) * sy);
  const pad = Math.round(28 * dpi / 96);
  const areaLeft = Math.max(0, px(x));
  const areaRight = Math.min(b.width, px(endX));
  const box = {
    left: Math.max(areaLeft, px(left) - pad),
    right: Math.min(areaRight, px(right) + pad),
    top: Math.max(0, py(y) - Math.round(6 * dpi / 96)),
    bottom: Math.min(b.height, py(endY)),
    width: b.width, height: b.height,
  };
  return { box, areaLeft, areaRight };
}

function bounds(raw, b, dpi) {
  return measuredBounds(raw, b, dpi)?.box ?? null;
}

// 字号缩小时保留原来的取景宽度。两侧尽量均分，碰到滚动区边缘就从另一侧补齐。
function widen({ box, areaLeft, areaRight }, minWidth) {
  const original = box.right - box.left;
  if (!Number.isFinite(minWidth) || minWidth <= original) return box;
  // 视频按偶数宽度编码，向上取整避免实际显示比请求少一个像素。
  const width = Math.min(areaRight - areaLeft, Math.ceil(minWidth / 2) * 2);
  const centered = box.left - Math.floor((width - original) / 2);
  const left = Math.max(areaLeft, Math.min(centered, areaRight - width));
  return { ...box, left, right: left + width };
}

// 同一窗口的多个观看者共用一个 UIA 进程。没有采集请求后自动退出，UIA 卡住时也要回收。
function createLayout({ native, accepts, launch = spawn }) {
  const workers = new Map();
  function stop(hwnd) {
    const w = workers.get(hwnd);
    if (!w) return;
    workers.delete(hwnd);
    clearTimeout(w.idle);
    clearTimeout(w.stalled);
    w.resolve();
    w.child.kill();
  }
  function start(hwnd) {
    const child = launch(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', script, '-WindowHandle', String(hwnd)], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const w = { child };
    workers.set(hwnd, w);
    w.ready = new Promise((resolve) => { w.resolve = resolve; });
    const done = () => { if (workers.get(hwnd) === w) stop(hwnd); };
    child.once('error', done);
    child.once('exit', done);
    w.stalled = setTimeout(done, 3500);
    createInterface({ input: child.stdout }).on('line', (line) => {
      if (workers.get(hwnd) !== w) return;
      if (!accepts(hwnd)) return done();
      try {
        w.dpi = native.windowDpi(hwnd);
        w.measured = measuredBounds(JSON.parse(line), native.frameBounds(hwnd), w.dpi);
      } catch { w.measured = null; }
      w.resolve();
      w.stalled.refresh();
    });
    w.idle = setTimeout(done, 5000);
    return w;
  }
  // 同步查询只复用已有测量，不启动进程或延长其寿命。尺寸或 DPI 改变后等下一次 UIA 测量。
  function current(hwnd) {
    const w = workers.get(hwnd);
    if (!w?.measured || !accepts(hwnd)) return null;
    const frame = native.frameBounds(hwnd);
    const { box, areaLeft, areaRight } = w.measured;
    if (!frame || frame.width !== box.width || frame.height !== box.height || native.windowDpi(hwnd) !== w.dpi) return null;
    return { box: { ...box }, areaLeft, areaRight };
  }
  async function get(hwnd, minWidth = 0) {
    if (!Number.isSafeInteger(hwnd) || hwnd <= 0 || !accepts(hwnd)) return null;
    const w = workers.get(hwnd) || start(hwnd);
    w.idle.refresh();
    await w.ready;
    if (workers.get(hwnd) !== w) return null;
    const measured = current(hwnd);
    return measured ? widen(measured, minWidth) : null;
  }
  return { get, current, close() { for (const hwnd of workers.keys()) stop(hwnd); } };
}

module.exports = { createLayout, bounds };
