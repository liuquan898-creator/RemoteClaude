'use strict';
const { createManualWindows } = require('./codex-manual');
const { createCodexSidebar } = require('./codex-sidebar');
const { createProbe } = require('./codex-windows');
const { findPreviousPopouts } = require('./codex-restore');

// 只有平铺和收起侧边栏可以使用两种来源的登记。本机手动开窗不依赖服务器连接。
function createCodexTiling({ native, codex, automatic, enabled, onPopout, onDestroyed, log = () => {} }) {
  let run;
  const manual = createManualWindows({
    native, enabled, onPopout: opened, log, navigating: codex.navigating,
    isAutomatic: (hwnd, pid) => automatic.isPending(hwnd, pid) || automatic.isPopout(hwnd, pid),
  });
  const forWindow = (hwnd, pid) => automatic.forWindow(hwnd, pid) || manual.forWindow(hwnd, pid);
  const sidebar = createCodexSidebar({
    native, enabled, log, bindings: { forWindow },
    verify(hwnd, binding) {
      if (codex.navigating()) return false;
      if (automatic.forWindow(hwnd, binding.pid)) return codex.verify(hwnd, binding, false);
      return manual.verify(hwnd, binding);
    },
  });
  // 窗口标记只证明这扇窗应占一格。不恢复会话绑定、侧栏操作或手机控制权限。
  function remember(hwnd, pid) {
    if (native.markCodexTiled(hwnd, pid)) run.marked.set(hwnd, pid);
    else log('无法保存 Codex 独立窗口的平铺标记');
  }
  function opened(hwnd) {
    const pid = native.windowPid(hwnd);
    if (run && enabled() && forWindow(hwnd, pid)) remember(hwnd, pid);
    onPopout(hwnd);
  }
  function start(logPath) {
    if (run) return;
    const state = run = { marked: new Map(), candidates: new Map(), pending: null };
    try {
      const windows = native.enumCodexWindows();
      manual.start(windows);
      const seen = new Set();
      for (const { hwnd, pid } of windows) {
        if (native.isCodexTiled(hwnd, pid)) state.marked.set(hwnd, pid);
        else {
          state.candidates.set(hwnd, pid);
          // 只有同一进程中除了主窗口还存在未标记的窗口，才需要读旧版日志。
          if (seen.has(pid) && logPath) state.legacy = { windows, logPath };
          seen.add(pid);
        }
      }
      if (state.marked.size) log('根据窗口标记恢复了 ' + state.marked.size + ' 个 Codex 独立窗口的平铺');
      pendingCodexRestore();
    } catch { log('无法核对已有的 Codex 窗口，本次跳过未确认的窗口'); }
  }
  function pendingCodexRestore() {
    const state = run;
    if (!state?.legacy || !enabled()) return state?.pending ?? null;
    const { windows, logPath } = state.legacy;
    state.legacy = null;
    const probe = createProbe();
    const valid = (hwnd, pid) => run === state && state.candidates.get(hwnd) === pid && enabled() &&
      !automatic.isPending(hwnd, pid) && !forWindow(hwnd, pid) &&
      native.isCodexWindow(hwnd) && native.windowPid(hwnd) === pid;
    // 给旧版升级的本机核对设总时限，避免卡住其他会话的重排和菜单。
    let timer;
    const cancelled = new Promise((resolve) => {
      state.cancel = () => resolve([]);
      timer = setTimeout(state.cancel, 5000);
    });
    const restore = findPreviousPopouts({ native, windows, logPath, probe, valid });
    state.pending = Promise.race([restore, cancelled]).then((previous) => {
      let count = 0;
      for (const { hwnd, pid } of previous) {
        if (!valid(hwnd, pid)) continue;
        remember(hwnd, pid);
        if (state.marked.has(hwnd)) count++;
      }
      if (count) log('从旧版恢复了 ' + count + ' 个 Codex 独立窗口的平铺');
    }).catch(() => log('旧版 Codex 窗口核对失败，保留未确认窗口的原位')).finally(() => {
      clearTimeout(timer);
      state.candidates.clear();
      state.cancel = state.pending = null;
      probe.close();
    });
    return state.pending;
  }
  const hooks = {
    pendingCodexRestore,
    isCodexPopout: (hwnd, pid) => !!run && enabled() && (!!forWindow(hwnd, pid) ||
      (run.marked.get(hwnd) === pid && native.isCodexTiled(hwnd, pid))),
    onCodexShown: manual.shown,
    onCodexArranged: sidebar.afterArrange,
    onCodexDestroyed(hwnd) {
      run?.marked.delete(hwnd);
      run?.candidates.delete(hwnd);
      manual.destroyed(hwnd);
      automatic.destroyed(hwnd);
      sidebar.destroyed(hwnd);
      onDestroyed?.(hwnd);
    },
  };
  return {
    hooks, start, opened,
    stop() {
      run?.cancel?.();
      run = null;
      manual.stop();
      sidebar.reset();
    },
    suspend: () => sidebar.suspend(),
    offline: () => sidebar.suspend((hwnd, pid) => !manual.forWindow(hwnd, pid)),
  };
}

module.exports = { createCodexTiling };
