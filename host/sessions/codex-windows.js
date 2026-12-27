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

function createWindowSessions({ native, enabled, probe = createProbe(), invoke = popout, onPopout,
  wait = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  // 只缓存本次运行中亲自核对过的映射。缓存用作定位提示，复用和输入前总是重新核对。
  const known = new Map();
  let controller = new AbortController();
  const exists = (w) => valid(w.pid) && native.isCodexWindow(w.hwnd) && native.windowPid(w.hwnd) === w.pid;
  const alive = (w) => enabled() && exists(w);
  const front = (w) => alive(w) && native.foreground() === w.hwnd && !native.isIconic(w.hwnd);
  function forget() {
    controller.abort();
    controller = new AbortController();
    known.clear();
    probe.close();
  }
  function lookup(id) {
    const w = known.get(id);
    if (w && !exists(w)) known.delete(id);
    return enabled() ? known.get(id) : undefined;
  }
  function forWindow(hwnd, pid) {
    if (!enabled()) return;
    for (const w of known.values()) {
      if (w.separate && hwnd === w.hwnd && pid === w.pid && exists(w) &&
          w.source !== hwnd && exists({ hwnd: w.source, pid })) return w;
    }
  }
  function remember(session, w, separate, created) {
    for (const [id, existing] of known) if (existing.hwnd === w.hwnd) known.delete(id);
    const title = 'Codex · ' + session.title;
    known.set(session.id, { ...w, id: session.id, title, hash: titleHash(session), separate });
    if (separate && created) onPopout?.(w.hwnd);
    return { ok: true, hwnd: w.hwnd, title, codexSession: session.id, created, envOk: true };
  }
  async function currentHash(w, allowPreview) {
    if (!alive(w) || native.isIconic(w.hwnd)) return '';
    const current = await probe.header(w.hwnd, allowPreview);
    return alive(w) && !native.isIconic(w.hwnd) ? current : '';
  }
  async function matches(w, hash, allowPreview = false) {
    return !!hash && await currentHash(w, allowPreview) === hash;
  }
  async function reuse(session, hash) {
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

  async function opened(session, hash, window) {
    const signal = controller.signal;
    const source = { hwnd: window.hwnd, pid: native.windowPid(window.hwnd) };
    // 深链接有时先激活窗口，再更新页头。读到旧标题时短暂重试，不把前台窗口当作目标会话。
    const readyBy = performance.now() + 4000;
    for (let i = 0; ; i++) {
      if (!front(source) || signal.aborted) return changed();
      const seen = await probe.header(source.hwnd);
      if (!front(source) || signal.aborted) return changed();
      if (seen && seen === hash) break;
      // 历史聊天不能在标题不可读时悄悄退回整窗输入。用户仍可在“已打开”手选窗口。
      if (i >= 20 || performance.now() >= readyBy) return changed();
      await wait(180);
    }
    const before = new Set(native.enumCodexWindows().map((w) => w.hwnd));
    if (!before.has(source.hwnd)) return changed();
    const invoked = await invoke(source.hwnd, source.pid, hash, signal);
    if (invoked) {
      // 新窗口常先进入前台，几秒后才挂上聊天页头。允许同进程的新句柄完成初始化。
      const deadline = performance.now() + 8000;
      for (let i = 0; i < 40 && performance.now() < deadline && !signal.aborted && enabled(); i++) {
        await wait(180);
        if (signal.aborted || !alive(source)) return changed();
        const fresh = native.enumCodexWindows().filter((w) => !before.has(w.hwnd));
        if (fresh.length > 1) return changed();
        const hwnd = fresh[0]?.hwnd;
        const fg = native.foreground();
        if (hwnd && fg === hwnd) {
          const w = { hwnd, pid: native.windowPid(hwnd), source: source.hwnd };
          if (w.pid !== source.pid) return changed();
          if (await matches(w, hash) && front(w) && !signal.aborted && alive(source)) {
            const current = native.enumCodexWindows().filter((x) => !before.has(x.hwnd));
            if (current.length !== 1 || current[0].hwnd !== hwnd) return changed();
            return remember(session, w, true, true);
          }
        } else if (fg !== source.hwnd && (!fg || before.has(fg) || native.windowPid(fg) !== source.pid)) return changed();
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
  return { reuse, opened, check, forget, lookup, forWindow, isPopout: (hwnd, pid) => !!forWindow(hwnd, pid) };
}

module.exports = { createWindowSessions, createProbe, uniqueTitle };
