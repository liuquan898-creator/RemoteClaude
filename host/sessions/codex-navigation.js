'use strict';

// Codex 的会话深链会交给最近获得焦点的窗口，独立子窗也在其中。
// 复用现有会话失败后、发送链接前调用。只调整主窗焦点，不向窗口输入任何按键。
function createNavigationGuard({ native, enabled, isIndependent, isPending = () => false,
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), log = () => {} }) {
  const allowed = () => enabled() && !native.isLocked?.();
  const valid = (id) => Number.isSafeInteger(id) && id > 0;
  const occupied = isIndependent || ((hwnd, pid) => native.isCodexTiled(hwnd, pid));
  function snapshot() {
    if (!allowed()) return null;
    const windows = new Map();
    for (const { hwnd, pid } of native.enumCodexWindows()) {
      if (!valid(hwnd) || !valid(pid) || windows.has(hwnd) || !native.isCodexWindow(hwnd) ||
          native.windowPid(hwnd) !== pid) return null;
      windows.set(hwnd, { pid, child: !!occupied(hwnd, pid), pending: !!isPending(hwnd, pid) });
    }
    return windows;
  }
  function stop(reason) {
    log('未发送 Codex 会话链接（' + reason + '）');
    return false;
  }
  return async function prepare() {
    try {
      const initial = snapshot();
      if (!initial) return false;
      if (!initial.size) return allowed();
      // 只有其余窗口都已登记或仍在核验时，才能从同一进程里排除它们。不能靠前后顺序猜主窗。
      const candidates = [...initial].filter(([, w]) => !w.child && !w.pending);
      if (candidates.length !== 1) return stop('无法唯一确定主窗口');
      if (initial.size === 1) return allowed();
      const [[hwnd, { pid }]] = candidates;
      const previous = native.foreground();
      const started = native.processStartedAt?.(pid);
      function unchanged() {
        const next = snapshot();
        if (!next || next.size !== initial.size || (started && native.processStartedAt(pid) !== started)) return false;
        for (const [h, w] of initial) {
          const same = next.get(h);
          if (w.pid !== pid || same?.pid !== pid || w.child !== same.child || w.pending !== same.pending) return false;
        }
        return allowed();
      }
      if (!unchanged() || native.foreground() !== previous) return stop('窗口已变化');
      if (native.isIconic(hwnd)) {
        if (!native.restoreIfMinimized(hwnd)) return stop('无法还原主窗口');
        await wait(100);
        if (!unchanged() || native.isIconic(hwnd)) return stop('主窗口未就绪');
      }
      const current = native.foreground();
      if (current !== hwnd) {
        if (current !== previous) return stop('前台已切换');
        native.bringToFront(hwnd, false);
      }
      // Win32 的前台切换和 Electron 的 focus 事件不同步。只激活一次，确认稳定后再交还导航。
      for (let i = 0; i <= 20; i++) {
        if (!unchanged() || native.isIconic(hwnd)) return stop('窗口已变化');
        const fg = native.foreground();
        if (fg === hwnd) {
          await wait(100);
          return unchanged() && !native.isIconic(hwnd) && native.foreground() === hwnd;
        }
        if (fg && fg !== previous) return stop('前台已切换');
        if (i < 20) await wait(50);
      }
      return stop('主窗口未能切至前台');
    } catch { return stop('无法核验主窗口'); }
  };
}

module.exports = { createNavigationGuard };
