'use strict';

const { readThreads, threadId } = require('./codex');
const { titleHash } = require('./codex-return');
const { createProbe, uniqueTitle } = require('./codex-windows');

// 为窗口列表提供标题和独立窗候选。关窗前仍须重新核对实际窗口和会话，不能直接按缓存关闭。
function createWindowTitles({ native, enabled, isIndependent = () => false, isPending = () => false,
  read = readThreads, probe = createProbe(),
  now = Date.now, timeoutMs = 1800, cacheMs = 30000 }) {
  const cache = new Map();
  const pending = new Map();
  // 原页身份只用于标注主窗，不能延长标题缓存或成为选窗、关窗的依据。
  const mirrored = new Map();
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
    if (w.independent !== independent(hwnd, pid)) return;
    // 还原后重新核验正常页头。转入最小化时也不能沿用未登记窗口的旧标题。
    const minimized = iconic(hwnd);
    if (minimized == null || (w.minimized !== minimized && (w.minimized || !w.independent))) return;
    return w;
  }
  function titleFor(hwnd, pid) {
    return cached(hwnd, pid)?.title || '';
  }
  function candidate(hwnd, pid) {
    const w = cached(hwnd, pid);
    if (!w?.strict || !w.independent || !w.id || iconic(hwnd) !== w.minimized) return;
    // 最小化复查期间仅保留旧显示名，等待本次实际读取的结果。
    if (w.minimized && pending.has(hwnd)) return;
    const result = { id: 'codex:' + w.id, hash: w.hash, title: w.title };
    if (w.minimized) result.minimized = true;
    return result;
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
  function apply(b, task, hash, strict = false) {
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
    if (row?.id && row.unique === undefined) {
      // 不论先探测主窗还是子窗，都要排除最近 400 项以外的重名，才能认作同一条会话。
      try { row.unique = uniqueTitle(read(undefined, { verifyId: row.id }), row.id) === hash; }
      catch { row.unique = false; }
    }
    // 即使新页头不在索引里，仍可据此拒绝显示明确不符的旧关窗入口。
    task.result = { pid, hash, title: row?.title || '', at, minimized, strict, independent: separate, id: row?.unique ? row.id : '' };
    const source = mirrored.get(hwnd);
    if (source && (source.pid !== pid || separate || source.id !== task.result.id)) mirrored.delete(hwnd);
    cache.set(hwnd, task.result);
  }
  async function inspect(b, task) {
    const { hwnd, pid, minimized } = task;
    if (pending.get(hwnd) !== task || !alive(hwnd, pid)) return;
    let hash, strict = false;
    try {
      // 只认可当前状态下直接读到的摘要。图片预览与 apply 中的最小化缓存仅用于显示和定位。
      hash = await (minimized ? probe.minimized(hwnd) : probe.header(hwnd, false, { allowPanel: true }));
      strict = !!hash;
      if (!minimized && !strict && pending.get(hwnd) === task && alive(hwnd, pid) && iconic(hwnd) === false) {
        hash = await probe.header(hwnd, true);
      }
    } catch {}
    apply(b, task, hash, strict);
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
      for (const [hwnd, w] of mirrored) if (!alive(hwnd, w.pid) || independent(hwnd, w.pid)) mirrored.delete(hwnd);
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
  // 与导航一样，只在同一进程中恰有一个未登记、非待核验窗口时认主窗。
  // 不能从列表位置、是否最小化或是否有关闭按钮反推窗口身份。
  function mainPairs(windows) {
    const groups = new Map();
    try {
      for (const w of windows) {
        if (isPending(w.hwnd, w.pid)) continue;
        if (!groups.has(w.pid)) groups.set(w.pid, { mains: [], children: [] });
        const group = groups.get(w.pid);
        (isIndependent(w.hwnd, w.pid) ? group.children : group.mains).push(w);
      }
    } catch { return []; }
    return [...groups.values()].filter((g) => g.mains.length === 1 && g.children.length);
  }
  function refreshList(windows, fast) {
    // 首包也要用同一套可见性规则，避免先显示两行，补图时又消失一行。
    if (fast && !windows.some((w) => mirrored.has(w.hwnd)) && !mainPairs(windows).length) return;
    return refresh(windows);
  }
  function visible(windows) {
    const hidden = new Set();
    function identified(w) {
      const item = cached(w.hwnd, w.pid);
      // 仅用于显示的最小化旧标题、切换状态中的窗口都不能让另一行消失。
      if (!item?.id || item.minimized !== !!w.minimized || (item.minimized && !item.strict)) return;
      return item;
    }
    for (const { mains: [main], children } of mainPairs(windows)) {
      const source = identified(main);
      if (!source || source.independent) continue;
      const duplicate = children.some((w) => {
        const child = identified(w);
        return child?.independent && child.id === source.id && child.hash === source.hash;
      });
      if (duplicate) {
        mirrored.set(main.hwnd, { pid: main.pid, id: source.id });
        hidden.add(main.hwnd);
      }
    }
    return windows.filter((w) => !hidden.has(w.hwnd));
  }
  function decorate(windows) {
    const counts = new Map();
    // 主窗只从列表里略过，实体窗口仍供深链、新建和重连。独立副本各自保留。
    const result = visible(windows).map((w, i) => {
      const current = cached(w.hwnd, w.pid);
      const generic = !w.title || /^(Codex|ChatGPT)$/i.test(w.title);
      // 关窗权限在编号后才确定。此时只要页头与旧名冲突，就不能再显示旧名。
      const changed = current && !generic && current.hash !== titleHash({ title: w.title.replace(/^Codex · /, '') });
      const source = mirrored.get(w.hwnd);
      const title = source && source.pid === w.pid && current?.id === source.id ? 'Codex · 主窗口' :
        current?.title || (generic || changed ? 'Codex · 窗口 ' + (i + 1) : w.title);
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
    mirrored.delete(hwnd);
    cache.delete(hwnd);
    pending.delete(hwnd);
  }
  function closeProbe() {
    try { probe.close?.(); } catch {}
  }
  function reset() {
    mirrored.clear();
    cache.clear();
    if (batch) finish(batch);
    closeProbe();
  }
  return { refresh, refreshList, decorate, titleFor, candidate, openIds, locateMinimized, destroyed, reset };
}

module.exports = { createWindowTitles };
