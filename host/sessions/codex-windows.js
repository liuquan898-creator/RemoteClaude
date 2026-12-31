'use strict';
const { spawn, execFile } = require('node:child_process');
const { createInterface } = require('node:readline');
const path = require('node:path');
const { titleHash } = require('./codex-return');

const shell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const script = (name) => ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
  path.join(__dirname, name).replace(/app\.asar([\\/])/, 'app.asar.unpacked$1')];
const valid = (n) => Number.isSafeInteger(n) && n > 0;
const digest = /^[a-f0-9]{64}$/;
const changed = () => ({ ok: false, code: 'codex-changed' });
const PENDING_MS = 150000;

// 只在有核对请求时读取标题。复用 PowerShell，避免每个输入事件都启动一个进程。
function createProbe(launch = spawn) {
  let worker;
  function close(w = worker) {
    if (!w || worker !== w) return;
    worker = null;
    clearTimeout(w.timer);
    for (const resolve of w.queue) resolve('');
    w.child.kill();
  }
  function start() {
    const child = launch(shell, script('codex-probe.ps1'), { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const w = worker = { child, queue: [] };
    const stop = () => close(w);
    child.once('error', stop);
    child.once('exit', stop);
    child.stdin.on('error', stop);
    createInterface({ input: child.stdout }).on('line', (line) => {
      if (worker !== w) return;
      if (!w.queue.length || (line && !digest.test(line))) return stop();
      w.queue.shift()(line);
      clearTimeout(w.timer);
      w.timer = setTimeout(stop, w.queue.length ? 2500 : 30000);
      w.timer.unref();
    });
    return w;
  }
  function header(hwnd, allowPreview = false) {
    if (!valid(hwnd)) return Promise.resolve('');
    return new Promise((resolve) => {
      try {
        const w = worker || start();
        if (w.queue.length >= 8) return resolve('');
        if (!w.queue.length) {
          clearTimeout(w.timer);
          w.timer = setTimeout(() => close(w), 2500);
          w.timer.unref();
        }
        w.queue.push(resolve);
        w.child.stdin.write((allowPreview === true ? 'p' : '') + hwnd + '\n');
      } catch { close(); resolve(''); }
    });
  }
  return { header, close };
}

function popout(hwnd, pid, hash, signal) {
  if (!valid(hwnd) || !valid(pid) || !digest.test(hash) || signal.aborted) return false;
  return new Promise((resolve) => {
    execFile(shell, [...script('codex-popout.ps1'), '-WindowHandle', String(hwnd), '-ProcessId', String(pid),
      '-ExpectedTitleHash', hash], { windowsHide: true, timeout: 4500, maxBuffer: 1024, signal },
    (err, out) => resolve(!err && out.trim() === 'ok'));
  });
}

// 截断的标题和同名聊天不能区分。只使用本机索引，控制端不能传入标题或摘要。
function uniqueTitle(sessions, id) {
  const s = sessions.find((row) => row.id === id);
  if (!s?.title || s.title === '未命名聊天' || sessions.some((row) => row !== s && row.title === s.title)) return '';
  return titleHash(s);
}

function createWindowSessions({ native, enabled, probe = createProbe(), invoke = popout, onPopout, log = () => {},
  wait = (ms) => new Promise((r) => setTimeout(r, ms)), now = () => performance.now() }) {
  // 只缓存本次运行中亲自核对过的映射。缓存用作定位提示，复用和输入前总是重新核对。
  const known = new Map();
  // 已确认执行了弹出动作，且唯一新增的同进程窗口曾到过前台，但尚无页头。
  // 与 known 分开，等待期间既不参与平铺，也没有关闭权限。
  const pending = new Map();
  let controller = new AbortController();
  const exists = (w) => valid(w.pid) && native.isCodexWindow(w.hwnd) && native.windowPid(w.hwnd) === w.pid;
  const alive = (w) => enabled() && exists(w);
  const front = (w) => alive(w) && native.foreground() === w.hwnd && !native.isIconic(w.hwnd);
  function forget() {
    controller.abort();
    controller = new AbortController();
    known.clear();
    for (const p of pending.values()) finish(p);
    probe.close();
  }
  function lookup(id) {
    const w = known.get(id);
    if (w && !exists(w)) known.delete(id);
    return enabled() ? known.get(id) : undefined;
  }
  function release(popup) {
    return !!popup && known.get(popup.id) === popup && known.delete(popup.id);
  }
  function forWindow(hwnd, pid) {
    if (!enabled()) return;
    for (const w of known.values()) {
      if (w.separate && hwnd === w.hwnd && pid === w.pid && exists(w) &&
          w.source !== hwnd && exists({ hwnd: w.source, pid })) return w;
    }
  }
  function isPending(hwnd, pid) {
    for (const { w } of pending.values()) if (hwnd === w.hwnd && pid === w.pid) return true;
    return false;
  }
  // DESTROY 发生后同一进程也可能重用句柄，原来的登记和待核验请求都不能沿用。
  function destroyed(hwnd) {
    for (const [id, w] of known) if (hwnd === w.hwnd || hwnd === w.source) known.delete(id);
    for (const p of pending.values()) if (hwnd === p.w.hwnd || hwnd === p.source.hwnd) finish(p);
  }
  function openedResult(session, w, created) {
    return { ok: true, hwnd: w.hwnd, title: 'Codex · ' + session.title, codexSession: session.id, created, envOk: true };
  }
  function remember(session, w, separate, created) {
    for (const [id, existing] of known) if (existing.hwnd === w.hwnd) known.delete(id);
    const result = openedResult(session, w, created);
    known.set(session.id, { ...w, id: session.id, title: result.title, hash: titleHash(session), separate });
    if (separate && created) onPopout?.(w.hwnd);
    return result;
  }
  async function currentHash(w, allowPreview) {
    if (!alive(w) || native.isIconic(w.hwnd)) return '';
    const current = await probe.header(w.hwnd, allowPreview);
    return alive(w) && !native.isIconic(w.hwnd) ? current : '';
  }
  async function matches(w, hash, allowPreview = false) {
    return !!hash && await currentHash(w, allowPreview) === hash;
  }
  function indexed(context, hash) {
    try { return !context.identity || context.identity() === hash; } catch { return false; }
  }
  function finish(p, result = null) {
    if (pending.get(p.session.id) !== p) return;
    pending.delete(p.session.id);
    clearTimeout(p.timer);
    p.resolve(result);
    log(result ? '独立窗口延迟核验成功，已通知平铺' :
      now() >= p.deadline ? '独立窗口延迟核验超时' : '独立窗口延迟核验已取消');
  }
  function active(p) {
    return pending.get(p.session.id) === p && now() < p.deadline && alive(p.w) && alive(p.source);
  }
  // 只查最初出现的句柄。用户在等待期间可切到别的聊天、操作其他窗口，不抢回焦点。
  async function checkPending(p) {
    try {
      if (!active(p)) return finish(p);
      const seen = await currentHash(p.w);
      if (!active(p)) return finish(p);
      if (!seen) return;
      if (seen !== p.hash || !indexed(p.context, p.hash)) return finish(p);
      finish(p, remember(p.session, p.w, true, true));
    } catch { finish(p); }
  }
  function poll(p) {
    p.timer = setTimeout(async () => {
      await checkPending(p);
      if (pending.get(p.session.id) === p) poll(p);
    }, 1000);
    p.timer.unref();
  }
  async function pendingSource(p) {
    // 弹出后有的版本会把来源切走。只能把仍显示目标的来源交给手机；
    // 否则上层可在导航锁之外等 pendingResult，不会误连其他聊天。
    const match = await matches(p.source, p.hash);
    if (!active(p) || !indexed(p.context, p.hash)) finish(p);
    if (pending.get(p.session.id) !== p) return (await p.promise) || changed();
    const result = match ? openedResult(p.session, p.source, false) : changed();
    return { ...result, pending: true, pendingResult: p.promise };
  }
  async function reuse(session, hash, context = {}) {
    const p = pending.get(session.id);
    if (p) {
      if (p.hash !== hash) {
        finish(p);
        return changed();
      }
      if (context.identity) p.context = context;
      await checkPending(p);
      if (pending.get(session.id) !== p) return (await p.promise) || changed();
      return pendingSource(p);
    }
    const w = lookup(session.id);
    // 上次只用了原窗口时，本次仍尝试弹出，避免一次回退永久改变打开方式。
    if (!w?.separate) return null;
    if (native.isIconic(w.hwnd) && native.restoreIfMinimized?.(w.hwnd)) await wait(400);
    if (lookup(session.id) !== w) return changed();
    const seen = await currentHash(w, true);
    // 预览刚打开或正在消失时，UIA 可能短暂无结果。保留登记，不能据此重复弹窗。
    if (lookup(session.id) !== w || !seen) return changed();
    if (seen !== hash) {
      known.delete(session.id);
      return null;
    }
    if (!front(w)) {
      native.bringToFront(w.hwnd, false);
      await wait(120);
      if (lookup(session.id) !== w || !front(w) || !await matches(w, hash, true)) return changed();
    }
    return lookup(session.id) === w && front(w) ? remember(session, w, w.separate, false) : changed();
  }

  async function opened(session, hash, window, context = {}) {
    if (pending.has(session.id)) return reuse(session, hash, context);
    const signal = controller.signal;
    const source = { hwnd: window.hwnd, pid: native.windowPid(window.hwnd) };
    // 深链接有时先激活窗口，再更新页头。读到旧标题时短暂重试，不把前台窗口当作目标会话。
    const readyBy = now() + 8000;
    for (let i = 0; ; i++) {
      if (!front(source) || signal.aborted) return changed();
      const seen = await probe.header(source.hwnd);
      if (!front(source) || signal.aborted) return changed();
      if (seen && seen === hash) break;
      // 历史聊天不能在标题不可读时悄悄退回整窗输入。用户仍可在“已打开”手选窗口。
      if (i >= 44 || now() >= readyBy) return changed();
      await wait(180);
    }
    const before = new Set(native.enumCodexWindows().map((w) => w.hwnd));
    if (!before.has(source.hwnd) || !indexed(context, hash) || (context.valid && !context.valid())) return changed();
    const invoked = await invoke(source.hwnd, source.pid, hash, signal);
    if (invoked) {
      // 新窗口常先进入前台，几秒后才挂上聊天页头。允许同进程的新句柄完成初始化。
      const deadline = now() + 8000;
      let candidate;
      for (let i = 0; i < 40 && now() < deadline && !signal.aborted && enabled(); i++) {
        await wait(180);
        if (signal.aborted || !alive(source)) return changed();
        const fresh = native.enumCodexWindows().filter((w) => !before.has(w.hwnd));
        if (fresh.length > 1) return changed();
        const hwnd = fresh[0]?.hwnd;
        const fg = native.foreground();
        if (hwnd && native.windowPid(hwnd) !== source.pid) return changed();
        if (!candidate && hwnd && fg === hwnd) {
          candidate = { hwnd, pid: source.pid, source: source.hwnd };
        }
        if (candidate) {
          if (candidate.hwnd !== hwnd || !alive(candidate)) return changed();
          const seen = await currentHash(candidate);
          if (signal.aborted || !alive(source) || !alive(candidate) || (seen && seen !== hash)) return changed();
          if (seen) {
            const current = native.enumCodexWindows().filter((x) => !before.has(x.hwnd));
            if (current.length !== 1 || current[0].hwnd !== hwnd || !indexed(context, hash)) return changed();
            return remember(session, candidate, true, true);
          }
        } else if (fg !== source.hwnd && (!fg || before.has(fg) || native.windowPid(fg) !== source.pid)) return changed();
      }
      if (candidate && !signal.aborted && alive(candidate) && alive(source)) {
        // 能读到预览文档却读不到普通页头时，窗口并非在等初始加载。
        // 若恰好在两次读取间加载完成，仍须用普通页头核验，不能凭预览登记。
        if (await currentHash(candidate, true) && !await matches(candidate, hash)) return changed();
        if (signal.aborted || !alive(candidate) || !alive(source)) return changed();
        // 部分桌面版本会先显示空窗口，实测约 95 秒后才加载会话。不要占用导航锁等这段时间。
        const current = native.enumCodexWindows().filter((x) => !before.has(x.hwnd));
        if (current.length !== 1 || current[0].hwnd !== candidate.hwnd) return changed();
        const p = { session, hash, w: candidate, source, context, deadline: now() + PENDING_MS,
          ...Promise.withResolvers() };
        pending.set(session.id, p);
        log('独立窗口尚未加载页头，开始延迟核验');
        poll(p);
        return pendingSource(p);
      }
    }
    // 没有明确的弹出控件时，仍可使用经过再次核验的原窗口。
    if (signal.aborted || !front(source) || !await matches(source, hash)) return changed();
    if (signal.aborted || !front(source)) return changed();
    return remember(session, source, false, false);
  }

  async function check(hwnd, pid, hash, requireFront, allowPreview = false) {
    const w = { hwnd, pid };
    return (!requireFront || front(w)) && await matches(w, hash, allowPreview) && (!requireFront || front(w));
  }
  return { reuse, opened, check, forget, lookup, release, forWindow, isPending, destroyed,
    isPopout: (hwnd, pid) => !!forWindow(hwnd, pid) };
}

module.exports = { createWindowSessions, createProbe, uniqueTitle };
