'use strict';

const { readThreads, threadId } = require('./codex');
const { titleHash } = require('./codex-return');
const { createProbe, uniqueTitle } = require('./codex-windows');

// 只为窗口列表和选中后的标题栏提供文字。绝不登记可复用、输入或关闭的窗口。
function createWindowTitles({ native, enabled, isIndependent = () => false, read = readThreads, probe = createProbe(),
  now = Date.now, timeoutMs = 1800, cacheMs = 30000 }) {
  const cache = new Map();
  const pending = new Map();
  let batch;

  function alive(hwnd, pid) {
    try {
      return enabled() && Number.isSafeInteger(hwnd) && hwnd > 0 && Number.isSafeInteger(pid) && pid > 0 &&
        native.isCodexWindow(hwnd) && native.windowPid(hwnd) === pid;
    } catch { return false; }
  }
  function independent(hwnd, pid) {
    try { return !!isIndependent(hwnd, pid); } catch { return false; }
  }
  function iconic(hwnd) {
    try { return native.isIconic(hwnd); } catch { return null; }
  }
  function cached(hwnd, pid) {
    const w = cache.get(hwnd);
    if (!w || w.pid !== pid || now() - w.at > cacheMs || !alive(hwnd, pid)) return;
    if (w.independent && !independent(hwnd, pid)) return;
    // 还原后重新核验正常页头。转入最小化时也不能沿用未登记窗口的旧标题。
    const minimized = iconic(hwnd);
    if (minimized == null || (w.minimized !== minimized && (w.minimized || !w.independent))) return;
    return w;
  }
  function titleFor(hwnd, pid) {
    return cached(hwnd, pid)?.title || '';
  }
  function openIds() {
    const ids = new Set();
    for (const [hwnd, w] of cache) {
      if (w.id && w.independent && cached(hwnd, w.pid)) ids.add('codex:' + w.id);
    }
    return ids;
  }

  function index() {
    const titles = new Map();
    try {
      for (const row of read()) {
        if (!threadId.test(row?.id) || typeof row.title !== 'string' || !row.title.trim() || row.title === '未命名聊天') continue;
        const hash = titleHash(row);
        if (!hash) continue;
        // 重名仍能显示文字，但不能把其中任意一条标成已打开。
        if (titles.has(hash)) titles.get(hash).id = '';
        else titles.set(hash, { title: 'Codex · ' + row.title, id: row.id });
      }
    } catch { titles.clear(); }
    return titles;
  }
  function apply(b, task, hash) {
    const { hwnd, pid, minimized } = task;
    if (batch !== b || pending.get(hwnd) !== task) return;
    pending.delete(hwnd);
    const previous = cache.get(hwnd);
    cache.delete(hwnd);
    if (!alive(hwnd, pid) || iconic(hwnd) !== minimized) return;
    const separate = independent(hwnd, pid);
    let at = now();
    // 最小化时 UIA 可能没有页头，只有原来的独立窗仍有标记时才沿用最近的显示名，不续期。
    if (!hash && minimized && separate && previous?.title && previous.independent && previous.pid === pid && at - previous.at <= cacheMs) {
      hash = previous.hash;
      at = previous.at;
    }
    if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) return;
    const row = (b.titles ??= index()).get(hash);
    if (separate && row?.id && row.unique === undefined) {
      // 列表只含最近 400 项，列表外重名也不得标记为已打开。
      try { row.unique = uniqueTitle(read(undefined, { verifyId: row.id }), row.id) === hash; }
      catch { row.unique = false; }
    }
    // 即使新页头不在索引里，仍可据此拒绝显示明确不符的旧关窗入口。
    task.result = { pid, hash, title: row?.title || '', at, minimized, independent: separate, id: row?.unique ? row.id : '' };
    cache.set(hwnd, task.result);
  }
  async function inspect(b, task) {
    const { hwnd, pid, minimized } = task;
    if (pending.get(hwnd) !== task || !alive(hwnd, pid)) return;
    let hash;
    try { hash = await (minimized ? probe.minimized(hwnd) : probe.header(hwnd, true)); } catch {}
    apply(b, task, hash);
  }
  function finish(b, timeout = false) {
    if (batch !== b) return;
    clearTimeout(b.timer);
    if (timeout) {
      for (const task of pending.values()) {
        try { apply(b, task, ''); } catch {}
      }
      closeProbe();
    }
    pending.clear();
    batch = null;
    b.resolve();
  }
  function pump(b) {
    if (batch !== b) return;
    // 探针的队列上限为 8。其它窗口不必等一个卡住的请求，整批共用一次超时。
    while (b.running < 6 && b.queue.length) {
      b.running++;
      inspect(b, b.queue.shift()).catch(() => {}).finally(() => {
        b.running--;
        pump(b);
      });
    }
    if (!b.running) finish(b);
  }
  async function refresh(windows) {
    if (!enabled()) return reset();
    if (!batch) {
      const b = batch = { ...Promise.withResolvers(), running: 0, queue: [] };
      b.timer = setTimeout(() => finish(b, true), timeoutMs);
      for (const [hwnd, w] of cache) if (!cached(hwnd, w.pid)) cache.delete(hwnd);
    }
    const b = batch;
    for (const { hwnd, pid, minimized = false } of windows) {
      const other = pending.get(hwnd);
      if (other && other.pid === pid && other.minimized === minimized) continue;
      const task = { hwnd, pid, minimized };
      pending.set(hwnd, task);
      b.queue.push(task);
    }
    pump(b);
    await b.promise;
  }
  async function locateMinimized(hwnd, pid) {
    const done = refresh([{ hwnd, pid, minimized: true }]);
    const task = pending.get(hwnd);
    await done;
    return task?.result && task.result === cached(hwnd, pid) && iconic(hwnd) ? task.result.hash : '';
  }
  function decorate(windows) {
    const counts = new Map();
    const result = windows.map((w, i) => {
      const current = cached(w.hwnd, w.pid);
      const generic = !w.title || /^(Codex|ChatGPT)$/i.test(w.title);
      const changed = w.closable && current && current.hash !== titleHash({ title: w.title?.replace(/^Codex · /, '') });
      const title = current?.title || (generic || changed ? 'Codex · 窗口 ' + (i + 1) : w.title);
      counts.set(title, (counts.get(title) || 0) + 1);
      const row = { ...w, title };
      if (w.closable && (changed || title !== w.title)) row.closable = false;
      return row;
    });
    for (const [i, w] of result.entries()) {
      if (!w.closable && counts.get(w.title) > 1) w.title += '（窗口 ' + (i + 1) + '）';
    }
    return result;
  }
  function destroyed(hwnd) {
    cache.delete(hwnd);
    pending.delete(hwnd);
  }
  function closeProbe() {
    try { probe.close?.(); } catch {}
  }
  function reset() {
    cache.clear();
    if (batch) finish(batch);
    closeProbe();
  }
  return { refresh, decorate, titleFor, openIds, locateMinimized, destroyed, reset };
}

module.exports = { createWindowTitles };
