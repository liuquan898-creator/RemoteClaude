'use strict';
const { execFile } = require('node:child_process');
const path = require('node:path');

const shell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const script = path.join(__dirname, 'codex-sidebar.ps1').replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
const positive = (n) => Number.isSafeInteger(n) && n > 0;

function collapse({ hwnd, pid, hash }, signal) {
  return new Promise((resolve) => {
    execFile(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
      script, '-WindowHandle', String(hwnd), '-ProcessId', String(pid), '-ExpectedTitleHash', hash],
    { windowsHide: true, timeout: 6000, maxBuffer: 512, signal }, (err, out) => {
      // 进程超时或输出不明时不能确定是否已按过按钮，不重复执行。
      resolve(err ? 'unknown' : out.trim());
    });
  });
}

// 仅处理本轮真正排入布局、仍有独立窗登记的窗口。第一次收起后即放手，用户可以自行重新打开。
function createCodexSidebar({ native, bindings, verify, enabled, log = () => {}, run = collapse, later = setTimeout }) {
  const tracked = new Map();
  let queue = Promise.resolve();

  function stop(s) {
    clearTimeout(s.timer);
    s.controller?.abort();
    s.controller = null;
  }
  function destroyed(hwnd) {
    const s = tracked.get(hwnd);
    if (!s) return;
    stop(s);
    tracked.delete(hwnd);
  }
  function reset() {
    for (const hwnd of tracked.keys()) destroyed(hwnd);
  }
  function suspend(shouldStop = () => true) {
    for (const s of tracked.values()) if (shouldStop(s.hwnd, s.pid)) stop(s);
  }
  function width(hwnd) {
    const frame = native.frameBounds(hwnd);
    const dpi = native.windowDpi(hwnd);
    return frame?.width && dpi > 0 ? Math.round(frame.width * 96 / dpi) : 0;
  }
  function binding(hwnd, pid) {
    if (!enabled() || !positive(hwnd) || !positive(pid) || !native.isCodexWindow(hwnd) ||
        native.windowPid(hwnd) !== pid || native.isIconic(hwnd)) return;
    const b = bindings.forWindow(hwnd, pid);
    if (b?.hwnd === hwnd && b.pid === pid && b.separate !== false && b.source !== hwnd &&
        typeof b.id === 'string' && b.id.startsWith('codex:') && /^[a-f0-9]{64}$/.test(b.hash)) return b;
  }
  function schedule(s, delay) {
    const controller = s.controller = new AbortController();
    s.timer = later(() => {
      queue = queue.then(() => check(s, controller)).catch(() => {
        log('无法确认 Codex 侧边栏状态，保留原窗口');
      }).finally(() => {
        if (s.controller === controller) s.controller = null;
      });
      return queue;
    }, delay);
    s.timer.unref?.();
  }
  async function check(s, controller) {
    const { hwnd, pid, id, hash } = s;
    const current = () => {
      if (controller.signal.aborted || s.controller !== controller) return false;
      const b = binding(hwnd, pid);
      return b?.id === id && b.hash === hash && Math.abs(width(hwnd) - s.width) <= 3;
    };
    if (!current()) return;
    const ready = await verify(hwnd, { id, pid }, false);
    if (!current()) return;
    // 已交给 UIA 后若进程意外中止，不能确定动作是否已执行，避免再次操作。
    s.done = ready;
    const result = ready ? await run({ hwnd, pid, hash }, controller.signal) : 'missing';
    if (controller.signal.aborted || s.controller !== controller) return;
    if (result === 'closed') {
      // 窄窗本来就收着。宽度相近的重排不会再次检查，更换屏幕时按实际缩放比较。
      s.done = false;
      s.closedAt = s.width;
      return;
    }
    if (result === 'missing' || result === 'busy') {
      s.done = ++s.retries > 2;
      if (!s.done && current()) schedule(s, 1700);
      return;
    }
    s.done = true;
    if (result === 'collapsed') log('已收起独立 Codex 会话窗口的侧边栏（' + hwnd + '）');
  }
  function afterArrange(windows) {
    // 延迟纠正布局时可能只传入部分窗口，不能据此取消其他窗口的任务。
    for (const { hwnd, pid } of windows) {
      const b = binding(hwnd, pid);
      if (!b) continue;
      const cssWidth = width(hwnd);
      if (!cssWidth) continue;
      let s = tracked.get(hwnd);
      if (s?.pid !== pid) {
        destroyed(hwnd);
        s = { hwnd, pid };
        tracked.set(hwnd, s);
      }
      if (s.done || (s.controller && s.id === b.id && s.hash === b.hash && Math.abs(cssWidth - s.width) <= 3)) continue;
      stop(s);
      if (s.closedAt && cssWidth < s.closedAt + 48) continue;
      Object.assign(s, { id: b.id, hash: b.hash, width: cssWidth, retries: 0 });
      schedule(s, 1300);
    }
  }
  return { afterArrange, destroyed, reset, suspend };
}

module.exports = { createCodexSidebar };
