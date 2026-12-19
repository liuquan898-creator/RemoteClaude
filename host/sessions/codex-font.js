'use strict';

// 键盘和其它窗口仍走原来的快捷键路径。只有字号栏能临时改变 Codex 窗口布局。
function fontKey(ev) {
  return ev?.t === 'k' && ev.font === true && ev.m === 1 && ['=', '-', '0'].includes(ev.k);
}

function sameFrame(a, b) {
  return a && b && ['left', 'top', 'width', 'height'].every((k) => Math.abs(a[k] - b[k]) <= 3);
}

function createCodexFont({ native, layout, enabled, canPress, ensureFront, settleKeyboard, sleep, later = setTimeout }) {
  const windows = new Map();

  function unchanged(h, s) {
    return native.isCodexWindow(h) && native.windowPid(h) === s.pid && !native.isIconic(h) &&
      native.windowDpi(h) === s.dpi && sameFrame(s.frame, native.frameBounds(h));
  }

  function restore(h, s, quitting = false) {
    if (windows.get(h) !== s) return;
    clearTimeout(s.retry);
    windows.delete(h);
    if (!s.original || !unchanged(h, s)) return;
    // 恢复最大化会夺走其它窗口的焦点。先等用户回到原窗口，手动移动过就不再还原。
    if (s.original.showCmd === 3 && native.foreground() !== h) {
      if (!quitting) {
        windows.set(h, s);
        s.retry = later(() => restore(h, s), 1000);
        s.retry.unref?.();
      }
      return;
    }
    native.restoreWindowPlacement(h, s.original);
  }

  function width(h) {
    const s = windows.get(h);
    if (!s) return 0;
    if (!unchanged(h, s)) {
      windows.delete(h);
      clearTimeout(s.retry);
      return 0;
    }
    return s.width;
  }

  // 仅用正在发送的画面已经测得的几何信息。不启动新探测，也不接受手机传来的尺寸或坐标。
  function prepare(viewer, h, key) {
    let s = windows.get(h);
    if (key === '0') {
      if (s) restore(h, s);
      return;
    }
    if (!enabled() || native.foreground() !== h || !native.isCodexWindow(h)) return;
    if (s && !width(h)) return;
    if (!s) {
      const measured = layout.current(h);
      const frame = native.frameBounds(h);
      const pid = native.windowPid(h);
      if (!pid || !measured || !frame || native.isIconic(h)) return;
      const { box, areaLeft, areaRight } = measured;
      if (box.width !== frame.width || box.height !== frame.height) return;
      // 取景宽度固定为首次操作前的正文加边距。缩小后留出空白，避免适应时又把字放大。
      const width = box.right - box.left;
      const extra = areaRight - areaLeft - width;
      s = { pid, frame, dpi: native.windowDpi(h), width, extra, viewers: new Set(), steps: 0 };
      windows.set(h, s);
    }
    clearTimeout(s.retry);
    s.viewers.add(viewer);
    s.steps += key === '=' ? 1 : -1;
    // 宽屏上的 Codex 会按字号等比放宽正文。仅当放大超过起始档时去掉多余横向留白，
    // 保留两侧面板、原高度和显示器，让应用自己重排，不能靠截掉文字来凑宽度。
    if (s.steps <= 0 || s.original || s.extra < 8 || !unchanged(h, s)) return;
    const original = native.getWindowPlacement(h);
    if (!original || ![1, 3].includes(original.showCmd) || native.foreground() !== h) return;
    const target = { ...s.frame, left: s.frame.left + Math.floor(s.extra / 2), width: s.frame.width - s.extra };
    if (!native.setNormalFrame(h, target)) {
      if (native.isCodexWindow(h) && native.windowPid(h) === s.pid) native.restoreWindowPlacement(h, original);
      return;
    }
    s.original = original;
    s.frame = native.frameBounds(h) || target;
    // 从最大化还原时，Windows 有时会根据旧显示器的 DPI 再缩放一次窗口。
    // 在同一次按键处理内按实际物理像素校正，不在后续帧中追着用户的手动操作调整。
    if (!sameFrame(s.frame, target) && native.foreground() === h && native.isCodexWindow(h) &&
        native.windowPid(h) === s.pid && native.setNormalFrame(h, target)) {
      s.frame = native.frameBounds(h) || target;
    }
  }

  async function press(viewer, h, key) {
    const pid = native.windowPid(h);
    const vk = native.keyToVk(key);
    if (!pid || !vk || !canPress(h) || !(await ensureFront(h))) return false;
    // 只在首次按键前激活窗口。两档之间切走或句柄被复用就停止，不能抢回前台。
    const ready = () => canPress(h) && native.windowPid(h) === pid && !native.isIconic(h) && native.foreground() === h;
    const count = key === '0' ? 1 : 2;
    for (let i = 0; i < count; i++) {
      if (!ready()) return false;
      const previous = windows.get(h);
      const steps = previous?.steps ?? 0;
      prepare(viewer, h, key);
      const inputs = native.tapInputs(vk, native.MOD_CTRL);
      if (!ready() || native.sendInputs(inputs) !== inputs.length) {
        // 排版可能改变前台。没实际发出的档位不计入后续取景。
        const current = windows.get(h);
        if (current && current === previous) current.steps = steps;
        else if (current) restore(h, current);
        return false;
      }
      // 给 Electron 留出处理第一档的时间。首次输入另有输入法等待，两者可以重叠。
      if (i + 1 < count) await Promise.all([settleKeyboard(h), sleep(60)]);
      else await settleKeyboard(h);
    }
    return true;
  }

  function release(viewer) {
    for (const [h, s] of [...windows]) {
      if (s.viewers.delete(viewer) && !s.viewers.size) restore(h, s);
    }
  }
  function close(quitting = false) {
    for (const [h, s] of [...windows]) restore(h, s, quitting);
  }
  return { prepare, press, width, release, close };
}

module.exports = { createCodexFont, fontKey };
