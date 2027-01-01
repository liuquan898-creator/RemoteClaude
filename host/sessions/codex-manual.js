'use strict';

const { readThreads } = require('./codex');
const { createProbe, uniqueTitle } = require('./codex-windows');
const { createLogReader } = require('./codex-manual-log');

// 本地右键「在新窗口打开」登记为独立窗口。输入绑定和关窗核对由各自的模块处理。
function createManualWindows({ native, enabled, isAutomatic, isPending = () => false, navigating = () => false, onPopout, log = () => {},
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
  // 手机成功登记时立即撤销后备候选，防止下一次轮询前断线或切页清除手机登记。
  function claimed(hwnd, pid) {
    const p = pending.get(hwnd);
    if (p?.pid === pid) cancel(p);
  }
  function destroyed(hwnd) {
    const pid = present.get(hwnd);
    if (!present.delete(hwnd)) return;
    cancel(pending.get(hwnd));
    known.delete(hwnd);
    // 旧来源销毁后，即使同一进程迅速复用了句柄，也不能把它当成最初的来源。
    for (const p of pending.values()) {
      p.sources.delete(hwnd);
      if (!p.sources.size) cancel(p);
    }
    return pid;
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
  function canInspect(p) {
    return !navigating() && !isPending(p.hwnd, p.pid) && !native.isIconic(p.hwnd);
  }
  async function poll(p) {
    try {
      if (!current(p)) return cancel(p);
      const uuid = await p.readLog(now());
      if (uuid === false || !current(p)) return cancel(p);
      // 手机导航和慢窗等待期间继续跟踪首个路由。若手机核验失败，仍可核对同一扇窗。
      if (uuid && p.uuid && p.uuid !== uuid) return cancel(p);
      if (uuid) p.uuid = uuid;
      if (uuid && canInspect(p)) {
        const hash = await probe.header(p.hwnd, false, { allowPanel: true });
        if (!current(p)) return cancel(p);
        // 自动改名时索引和页头可能相差几秒。仍需同一首路由、唯一标题和页头一致才登记。
        if (hash && canInspect(p) && identity(uuid) === hash) {
          cancel(p);
          known.set(p.hwnd, { hwnd: p.hwnd, pid: p.pid, id: 'codex:' + uuid, hash });
          log('已核验 Codex 独立会话窗口，通知平铺');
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
  return { start, stop, shown, claimed, destroyed, forWindow, verify,
    isPending: (hwnd, pid) => pending.get(hwnd)?.pid === pid,
    isPopout: (hwnd, pid) => !!forWindow(hwnd, pid) };
}

module.exports = { createManualWindows };
