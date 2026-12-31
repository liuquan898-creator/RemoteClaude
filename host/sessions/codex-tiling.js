'use strict';
const { createManualWindows } = require('./codex-manual');
const { createCodexSidebar } = require('./codex-sidebar');

// 只有平铺和收起侧边栏可以使用两种来源的登记。本机手动开窗不依赖服务器连接。
function createCodexTiling({ native, codex, automatic, enabled, onPopout, log }) {
  const manual = createManualWindows({
    native, enabled, onPopout, log, navigating: codex.navigating,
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
  const hooks = {
    isCodexPopout: (hwnd, pid) => !!forWindow(hwnd, pid),
    onCodexShown: manual.shown,
    onCodexArranged: sidebar.afterArrange,
    onCodexDestroyed(hwnd) {
      manual.destroyed(hwnd);
      automatic.destroyed(hwnd);
      sidebar.destroyed(hwnd);
    },
  };
  return {
    hooks,
    start() {
      try { manual.start(); } catch { log('无法核对已有的 Codex 窗口，本次跳过手动开窗识别'); }
    },
    stop() { manual.stop(); sidebar.reset(); },
    suspend: () => sidebar.suspend(),
    offline: () => sidebar.suspend((hwnd, pid) => !manual.forWindow(hwnd, pid)),
  };
}

module.exports = { createCodexTiling };
