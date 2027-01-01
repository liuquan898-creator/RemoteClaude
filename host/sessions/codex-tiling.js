'use strict';
const { createManualWindows } = require('./codex-manual');
const { createCodexSidebar } = require('./codex-sidebar');
const { createProbe } = require('./codex-windows');
const { findPreviousPopouts } = require('./codex-restore');

// 两种来源的独立窗口共用平铺登记。本机手动开窗不依赖服务器连接。
function createCodexTiling({ native, codex, automatic, enabled, onPopout, onDestroyed, log = () => {}, now = Date.now }) {
  let run;
  const manual = createManualWindows({
    native, enabled, onPopout: opened, log, navigating: codex.navigating,
    isAutomatic: (hwnd, pid) => automatic.isPopout(hwnd, pid),
    isPending: (hwnd, pid) => automatic.isPending(hwnd, pid),
  });
  const forWindow = (hwnd, pid) => automatic.forWindow(hwnd, pid) || manual.forWindow(hwnd, pid);
  // 新窗口从 SHOW 到手机进入延迟核验也有几秒空档，优先由实时核验处理。
  const checking = (hwnd, pid) => manual.isPending(hwnd, pid) || automatic.isPending(hwnd, pid);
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
    const marked = native.markCodexTiled(hwnd, pid);
    if (marked || automatic.isPopout(hwnd, pid)) manual.claimed(hwnd, pid);
    if (marked) run.marked.set(hwnd, pid);
    else log('无法保存 Codex 独立窗口的平铺标记');
  }
  function opened(hwnd) {
    const pid = native.windowPid(hwnd);
    if (run && enabled() && forWindow(hwnd, pid)) remember(hwnd, pid);
    onPopout(hwnd);
  }
  function start(logPath) {
    if (run) return;
    const state = run = { logPath, marked: new Map(), candidates: new Map(), retired: new Map(), pending: null };
    try {
      const windows = native.enumCodexWindows();
      manual.start(windows);
      for (const { hwnd, pid } of windows) {
        if (native.isCodexTiled(hwnd, pid)) state.marked.set(hwnd, pid);
      }
      if (state.marked.size) log('根据窗口标记恢复了 ' + state.marked.size + ' 个 Codex 独立窗口的平铺');
      recover(state, windows);
    } catch { log('无法核对已有的 Codex 窗口，本次跳过未确认的窗口'); }
  }
  // 同一批窗口最多核对三次。只在已有的重排或导航入口重试，不启动轮询或递归重排。
  function recover(state, windows) {
    if (!state.logPath || !enabled()) return null;
    if (state.retired.size) {
      const active = new Set(windows.map((w) => w.pid));
      for (const [hwnd, pid] of state.retired) if (!active.has(pid)) state.retired.delete(hwnd);
    }
    const candidates = new Map();
    const seen = new Set();
    const groups = new Set();
    for (const { hwnd, pid } of windows) {
      if (native.isCodexTiled(hwnd, pid)) {
        state.marked.set(hwnd, pid);
        continue;
      }
      if (state.retired.get(hwnd) === pid || checking(hwnd, pid) || forWindow(hwnd, pid)) continue;
      candidates.set(hwnd, pid);
      if (seen.has(pid)) groups.add(pid);
      seen.add(pid);
    }
    if (!groups.size) {
      state.retry = null;
      return null;
    }
    // 保留相同进程内的所有窗口，交给恢复模块对照主窗、已登记子窗和未确认窗口。
    const relevant = windows.filter((w) => groups.has(w.pid));
    const key = relevant.map(({ hwnd, pid, minimized }) =>
      [pid, hwnd, +!!minimized, +candidates.has(hwnd)].join(':')).sort().join(',');
    if (state.retry?.key !== key) state.retry = { key, attempts: 0, after: 0 };
    const retry = state.retry;
    if (retry.attempts >= 3 || now() < retry.after) return null;
    retry.attempts++;
    state.candidates = candidates;
    const probe = createProbe();
    const valid = (hwnd, pid) => run === state && candidates.get(hwnd) === pid && enabled() &&
      !checking(hwnd, pid) && !forWindow(hwnd, pid) && !native.isCodexTiled(hwnd, pid) &&
      native.isCodexWindow(hwnd) && native.windowPid(hwnd) === pid;
    // 给旧版升级的本机核对设总时限，避免卡住其他会话的重排和菜单。
    let timer;
    const cancelled = new Promise((resolve) => {
      state.cancel = () => resolve([]);
      timer = setTimeout(state.cancel, 5000);
    });
    const restore = findPreviousPopouts({ native, windows: relevant, logPath: state.logPath, probe, valid });
    state.pending = Promise.race([restore, cancelled]).then((previous) => {
      const added = [];
      for (const { hwnd, pid } of previous) {
        if (!valid(hwnd, pid)) continue;
        remember(hwnd, pid);
        if (state.marked.get(hwnd) === pid && native.isCodexTiled(hwnd, pid)) added.push({ hwnd, pid });
      }
      if (added.length) log('根据本机开窗记录恢复了 ' + added.length + ' 个 Codex 独立窗口的平铺');
      return added;
    }).catch(() => {
      log('Codex 窗口核对失败，保留未确认窗口的原位');
      return [];
    }).finally(() => {
      clearTimeout(timer);
      candidates.clear();
      retry.after = now() + 5000;
      state.notifying = state.cancel = state.pending = null;
      probe.close();
    });
    return state.pending;
  }
  function pendingCodexRestore() {
    if (!run?.logPath || !enabled()) return null;
    if (run.pending) return run.pending;
    try { return recover(run, native.enumCodexWindows()); }
    catch { return null; }
  }
  function beforeNavigate() {
    const state = run;
    const pending = pendingCodexRestore();
    if (!pending) return null;
    if (state.notifying === pending) return pending;
    state.notifying = pending;
    // 导航开始前发现旧窗可能仅复用，不会再收到 SHOW。对整批新登记只通知一次。
    return pending.then((added) => {
      if (run !== state || !enabled()) return;
      const found = added.find(({ hwnd, pid }) => hooks.isCodexPopout(hwnd, pid) && !native.isIconic(hwnd));
      if (found) onPopout(found.hwnd);
    });
  }
  function suspend() {
    sidebar.suspend();
    run?.candidates.clear();
    run?.cancel?.();
  }
  // 锁屏时平铺引擎看不到已登记的子窗。解锁后先补查，再由主进程合并安排一次重排。
  function resume() {
    const state = run;
    if (!state || !enabled()) return null;
    if (state.pending) return state.candidates.size ? state.pending :
      state.pending.then(() => run === state ? resume() : null);
    state.retry = null;
    try {
      const windows = native.enumCodexWindows();
      return recover(state, windows) ||
        (windows.some(({ hwnd, pid }) => hooks.isCodexPopout(hwnd, pid)) ? Promise.resolve() : null);
    } catch { return null; }
  }
  const hooks = {
    pendingCodexRestore,
    isCodexPopout: (hwnd, pid) => !!run && enabled() && (!!forWindow(hwnd, pid) ||
      (run.marked.get(hwnd) === pid && native.isCodexTiled(hwnd, pid))),
    onCodexShown: manual.shown,
    onCodexArranged: sidebar.afterArrange,
    onCodexDestroyed(hwnd) {
      // WinEvent 销毁通知已无法查询 PID。若同一进程复用了旧句柄，须走新 SHOW 或手机核验，
      // 禁止重试时凭旧版日志把这个句柄再认回来。
      const pid = manual.destroyed(hwnd) || run?.candidates.get(hwnd) || run?.marked.get(hwnd);
      if (pid) run?.retired.set(hwnd, pid);
      run?.marked.delete(hwnd);
      run?.candidates.delete(hwnd);
      automatic.destroyed(hwnd);
      sidebar.destroyed(hwnd);
      onDestroyed?.(hwnd);
    },
  };
  return {
    hooks, start, opened, suspend, resume, beforeNavigate, isPending: checking,
    stop() {
      run?.cancel?.();
      run = null;
      manual.stop();
      sidebar.reset();
    },
    offline: () => sidebar.suspend((hwnd, pid) => !manual.forWindow(hwnd, pid)),
  };
}

module.exports = { createCodexTiling };
