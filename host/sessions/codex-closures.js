'use strict';

const { isCodexId, threadId } = require('./codex');
const { titleHash } = require('./codex-return');

// 只记下发给手机的关窗选项，不改变输入、复用、平铺或侧栏所用的登记。
// 一个聊天可能同时有多扇独立窗口，每扇窗都用自己的 HWND 和完整显示名称。
function createWindowClosures({ native, enabled, isIndependent, candidate, isPending = () => false }) {
  let offers = new Map();

  function current(hwnd, pid) {
    return Number.isSafeInteger(hwnd) && hwnd > 0 && Number.isSafeInteger(pid) && pid > 0 &&
      enabled() && native.isCodexWindow(hwnd) && native.windowPid(hwnd) === pid &&
      !isPending(hwnd, pid) && isIndependent(hwnd, pid);
  }
  function decorate(windows) {
    const next = new Map();
    const rows = windows.map((w) => ({ ...w, closable: false }));
    try {
      if (!enabled()) return rows;
      for (const [i, row] of rows.entries()) {
        const { hwnd, pid, title } = row;
        const minimized = !!row.minimized;
        // 只看这扇独立窗口的身份。主窗口、其它窗口及其开关顺序都不参与授权。
        if (!current(hwnd, pid) || native.isIconic(hwnd) !== minimized) continue;
        const verified = candidate(hwnd, pid);
        if (!verified || (verified.minimized ?? false) !== minimized ||
            !isCodexId(verified.id) || !threadId.test(verified.id.slice(6)) ||
            !verified.title?.startsWith('Codex · ') || !verified.hash ||
            titleHash({ title: verified.title.slice('Codex · '.length) }) !== verified.hash) continue;
        // 不从手机传来的文字剥离编号，也不按标题去别处找一扇相似的窗。
        if (title !== verified.title && title !== verified.title + '（窗口 ' + (i + 1) + '）') continue;
        const { id, hash } = verified;
        const old = offers.get(hwnd);
        // 补图或其他控制端重复刷新相同列表时，保留对象，以便正在核对的关窗请求继续。
        const same = old && old.pid === pid && old.minimized === minimized && old.title === title &&
          old.id === id && old.hash === hash;
        next.set(hwnd, same ? old : { hwnd, pid, minimized, id, hash, title });
        row.closable = true;
      }
    } catch {
      next.clear();
      for (const row of rows) row.closable = false;
    } finally {
      offers = next;
    }
    return rows;
  }
  function forWindow(hwnd, pid) {
    const offer = offers.get(hwnd);
    if (!offer) return;
    // 列表可能已显示超过标题缓存期限。点击时由 closeWindow 重新核对状态、索引与窗口标题。
    try {
      if (offer.pid === pid && current(hwnd, pid)) return offer;
    } catch {}
    offers.delete(hwnd);
  }
  function destroyed(hwnd) {
    offers.delete(hwnd);
  }
  return { decorate, forWindow, destroyed, reset: () => offers.clear() };
}

module.exports = { createWindowClosures };
