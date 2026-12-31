'use strict';

const { readThreads } = require('./codex');
const { createProbe, uniqueTitle } = require('./codex-windows');
const { createLogReader } = require('./codex-manual-log');

// 本地右键「在新窗口打开」登记为独立窗口。输入绑定和关窗核对由各自的模块处理。
function createManualWindows({ native, enabled, isAutomatic, navigating = () => false, onPopout, log = () => {},
  read = readThreads, probe = createProbe(), createReader = createLogReader, now = Date.now }) {
  const present = new Map();
  const pending = new Map();
  const known = new Map();
  let running = false;
  const alive = ({ hwnd, pid }) => native.isCodexWindow(hwnd) && native.windowPid(hwnd) === pid;
  const identity = (uuid) => uniqueTitle(read(undefined, { verifyId: uuid }), uuid);

  function cancel(p) {
    if (p && pending.get(p.hwnd) === p) {
      clearTimeout(p.timer);
      pending.delete(p.hwnd);
    }
  }
  function destroyed(hwnd) {
    if (!present.delete(hwnd)) return;
    cancel(pending.get(hwnd));
    known.delete(hwnd);
    // 旧来源销毁后，即使同一进程迅速复用了句柄，也不能把它当成最初的来源。
    for (const p of pending.values()) {
      p.sources.delete(hwnd);
      if (!p.sources.size) cancel(p);
    }
  }
  function stop() {
    running = false;
    for (const p of pending.values()) cancel(p);
    present.clear();
    known.clear();
    probe.close();
  }
  function start(windows) {
    if (running) return;
    // 已有窗口只作为来源，不当作新 SHOW。跨重启的平铺资格由 codex-tiling 单独恢复。
    for (const { hwnd, pid } of windows ?? native.enumCodexWindows()) present.set(hwnd, pid);
    running = true;
  }
  function forWindow(hwnd, pid) {
    const w = known.get(hwnd);
    if (w && w.pid === pid && running && enabled() && alive(w)) return w;
  }
  async function verify(hwnd, binding) {
    try {
      const w = forWindow(hwnd, binding?.pid);
      if (!w || w.id !== binding.id || native.isIconic(hwnd)) return false;
      const hash = await probe.header(hwnd);
      return hash === w.hash && forWindow(hwnd, w.pid) === w && !native.isIconic(hwnd) &&
        identity(w.id.slice(6)) === hash;
    } catch { return false; }
  }
  function current(p) {
    return pending.get(p.hwnd) === p && running && enabled() && !isAutomatic(p.hwnd, p.pid) && now() < p.deadline &&
      alive(p) && [...p.sources].some((hwnd) => present.get(hwnd) === p.pid && alive({ hwnd, pid: p.pid }));
  }
  async function poll(p) {
    try {
      if (!current(p)) return cancel(p);
      const uuid = await p.readLog(now());
      if (uuid === false || !current(p)) return cancel(p);
      // 导航期间继续记下各窗首个路由，只推迟 UIA 核验。手机一旦认领了具体句柄，
      // current() 会终止这个候选，不影响同时从电脑上打开的其他聊天。
      if (uuid && !navigating() && !native.isIconic(p.hwnd)) {
        const hash = await probe.header(p.hwnd);
        if (!current(p)) return cancel(p);
        if (hash && !native.isIconic(p.hwnd) && !navigating()) {
          cancel(p);
          if (identity(uuid) !== hash) return;
          known.set(p.hwnd, { hwnd: p.hwnd, pid: p.pid, id: 'codex:' + uuid, hash });
          log('已核验从桌面打开的 Codex 会话窗口，通知平铺');
          onPopout(p.hwnd);
          return;
        }
      }
      schedule(p);
    } catch { cancel(p); }
  }
  function schedule(p) {
    p.timer = setTimeout(() => poll(p), 1000);
    p.timer.unref();
  }
  function shown(hwnd, pid) {
    if (!running || present.get(hwnd) === pid || !alive({ hwnd, pid })) return;
    destroyed(hwnd);
    const sources = new Set([...present].filter(([, owner]) => owner === pid).map(([h]) => h));
    present.set(hwnd, pid);
    if (!sources.size || !enabled() || isAutomatic(hwnd, pid)) return;
    const at = now();
    const p = { hwnd, pid, sources, readLog: createReader(pid, at), deadline: at + 160000 };
    pending.set(hwnd, p);
    schedule(p);
  }
  return { start, stop, shown, destroyed, forWindow, verify, isPopout: (hwnd, pid) => !!forWindow(hwnd, pid) };
}

module.exports = { createManualWindows };
