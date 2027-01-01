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
  function request(hwnd, prefix) {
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
        w.child.stdin.write(prefix + hwnd + '\n');
      } catch { close(); resolve(''); }
    });
  }
  return {
    // 数字只读真实聊天页头。w 也识别工作区面板，p 还可识别图片预览。
    header: (hwnd, allowPreview, { allowPanel = false } = {}) =>
      request(hwnd, allowPreview === true ? 'p' : allowPanel === true ? 'w' : ''),
    minimized: (hwnd) => request(hwnd, 'm'),
    close,
  };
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

function createWindowSessions({ native, enabled, probe = createProbe(), invoke = popout, onPopout, isIndependent,
  locateMinimized, titleFor, log = () => {},
  wait = (ms) => new Promise((r) => setTimeout(r, ms)), now = () => performance.now() }) {
  // 只缓存本次运行中亲自核对过的映射。缓存用作定位提示，复用和输入前总是重新核对。
  const known = new Map();
  // 已确认执行了弹出动作，且唯一新增的同进程窗口曾到过前台，但尚无页头。
  // 与 known 分开，等待期间既不参与平铺，也没有关闭权限。
  const pending = new Map();
  const checking = new Set();
  let controller = new AbortController();
  const exists = (w) => valid(w.pid) && native.isCodexWindow(w.hwnd) && native.windowPid(w.hwnd) === w.pid;
  const alive = (w) => enabled() && exists(w);
  const front = (w) => alive(w) && native.foreground() === w.hwnd && !native.isIconic(w.hwnd);
  function forget() {
    controller.abort();
    controller = new AbortController();
    known.clear();
    for (const p of pending.values()) finish(p, null, '已清除窗口登记');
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
    for (const w of checking) if (w.hwnd === hwnd) checking.delete(w);
    for (const [id, w] of known) if (hwnd === w.hwnd || hwnd === w.source) known.delete(id);
    for (const p of pending.values()) {
      if (hwnd === p.w.hwnd || hwnd === p.source.hwnd) finish(p, null, '窗口已销毁');
    }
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
  async function currentHash(w, allowPreview = false, options) {
    if (!alive(w) || native.isIconic(w.hwnd)) return '';
    const current = await probe.header(w.hwnd, allowPreview, options);
    return alive(w) && !native.isIconic(w.hwnd) ? current : '';
  }
  // 识别独立窗口和操作聊天内容分别核验。面板可以遮住标题，不能代替输入前的页头。
  const windowHash = (w) => currentHash(w, false, { allowPanel: true });
  async function matches(w, hash, allowPreview = false) {
    return !!hash && await currentHash(w, allowPreview) === hash;
  }
  function indexed(context, hash) {
    try { return !context.identity || context.identity() === hash; } catch { return false; }
  }
  // 只在已执行弹出操作后跟踪改名。始终按最初的会话编号读取全索引中的唯一标题。
  function currentSession({ session, hash, context }) {
    if (!context.currentSession) return indexed(context, hash) ? { session, hash } : null;
    try {
      const latest = context.currentSession();
      if (!latest || latest.id !== session.id) return null;
      const fresh = uniqueTitle([latest], session.id);
      return fresh ? { session: latest, hash: fresh } : null;
    } catch { return null; }
  }
  // 返回当前已核实的会话、继续等待（null）或停止核验的原因。预览不能代替真正的聊天页头。
  async function checkPopup(p, current) {
    const seen = await windowHash(p.w);
    if (!current()) return { reason: '窗口或进程已变化' };
    if (!seen) return null;
    for (let i = 0; ; i++) {
      const latest = currentSession(p);
      if (!latest) return { reason: '原会话已失效或标题不唯一' };
      if (seen === latest.hash) return latest;
      // 索引先更新，子窗仍在显示最初的标题。等普通页头追上新名字再登记。
      if (seen === p.hash) return null;
      // 页头也可能先完成改名。短暂等待索引，但不能把期间又切过页的窗口当作原聊天。
      if (!p.context.currentSession || latest.hash !== p.hash || i >= 6) return { reason: '页头与原会话不符' };
      await wait(200);
      if (!current() || await windowHash(p.w) !== seen || !current()) return { reason: '复查期间窗口或页头已变化' };
    }
  }
  function finish(p, result = null, reason = '窗口、进程或共享状态已变化') {
    if (pending.get(p.session.id) !== p) return;
    pending.delete(p.session.id);
    clearTimeout(p.timer);
    p.resolve(result);
    log(result ? '独立窗口延迟核验成功，已通知平铺' :
      now() >= p.deadline ? '独立窗口延迟核验超时' : '独立窗口延迟核验已取消（' + reason + '）');
  }
  function active(p) {
    return pending.get(p.session.id) === p && now() < p.deadline && alive(p.w) && alive(p.source);
  }
  // 只查最初出现的句柄。用户在等待期间可切到别的聊天、操作其他窗口，不抢回焦点。
  async function checkPending(p) {
    try {
      if (!active(p)) return finish(p);
      const match = await checkPopup(p, () => active(p));
      if (!active(p)) return finish(p);
      if (!match) return;
      if (match.reason) return finish(p, null, match.reason);
      if (!indexed(p.context, match.hash)) return finish(p, null, '核验期间会话索引已变化');
      finish(p, remember(match.session, p.w, true, true));
    } catch { finish(p, null, '读取窗口信息失败'); }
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
    const seen = await windowHash(p.source);
    const latest = currentSession(p);
    if (!active(p)) finish(p);
    else if (!latest) finish(p, null, '原会话已失效或标题不唯一');
    if (pending.get(p.session.id) !== p) return (await p.promise) || changed();
    const result = seen === latest.hash ? openedResult(latest.session, p.source, false) : changed();
    return { ...result, pending: true, pendingResult: p.promise };
  }
  // Windows 可能稍后才完成激活。只切一次，不发 Alt，用户改切到其他窗口就停止。
  async function activate(w, current) {
    if (!current() || native.isIconic(w.hwnd)) return false;
    if (front(w)) return true;
    const previous = native.foreground();
    native.bringToFront(w.hwnd, false);
    const deadline = now() + 1000;
    for (let i = 0; i < 20 && now() < deadline; i++) {
      await wait(50);
      if (!current() || native.isIconic(w.hwnd)) return false;
      const fg = native.foreground();
      if (fg === w.hwnd) return true;
      if (fg && fg !== previous) return false;
    }
    return false;
  }
  // 复用已有子窗只决定这次选窗，能否关闭由「已打开」列表单独核对。
  // 若深链已把旧的自动弹窗切到另一聊天，也不能继续沿用旧登记。
  function useExisting(session, w) {
    for (const [id, old] of known) if (old.hwnd === w.hwnd && id !== session.id) known.delete(id);
    return openedResult(session, w, false);
  }
  async function findIndependent(session, hash, context, skip) {
    if (!isIndependent) return null;
    const signal = controller.signal;
    const previous = native.foreground();
    const rank = (w) => w.minimized ? 2 : w.hwnd === previous ? 0 : 1;
    const validTitle = () => !!hash && typeof context.identity === 'function' && indexed(context, hash);
    const candidates = native.enumCodexWindows().filter((w) => w.hwnd !== skip && isIndependent(w.hwnd, w.pid));
    let uncertain = false;
    for (const w of candidates.sort((a, b) => rank(a) - rank(b))) {
      if (signal.aborted || !enabled()) return changed();
      const { hwnd, pid } = w;
      checking.add(w);
      const current = () => checking.has(w) && !signal.aborted && alive(w) && isIndependent(hwnd, pid);
      try {
        if (!current()) continue;
        const minimized = native.isIconic(hwnd);
        const hinted = titleFor?.(hwnd, pid) === 'Codex · ' + session.title;
        let seen;
        try { seen = minimized ? await locateMinimized?.(hwnd, pid) : await probe.header(hwnd, true); }
        catch { /* 列表里的名称只用于防止重复弹窗，不能作为选窗凭据。 */ }
        if (!seen && hinted) {
          if (!minimized && current()) {
            await wait(120);
            if (current()) {
              try { seen = await currentHash(w, true); } catch {}
            }
          }
          if (!seen) uncertain = true;
        }
        if (!seen || seen !== hash) continue;
        // 命中后任何核验失败都不再打深链或弹新窗。最小化的标题仅供定位。
        if (!current() || !validTitle()) return changed();
        if (minimized) {
          if (native.isIconic(hwnd) && native.restoreIfMinimized?.(hwnd)) await wait(400);
          if (!current() || !await matches(w, hash, true) || !current() || !validTitle()) return changed();
        }
        const fg = native.foreground();
        if (fg !== previous && fg !== hwnd) return changed();
        if (!await activate(w, current) || !current() || !front(w) || !await matches(w, hash, true) ||
            !current() || !front(w) || !validTitle()) return changed();
        return useExisting(session, w);
      } catch {
        return changed();
      } finally { checking.delete(w); }
    }
    return uncertain || signal.aborted || !enabled() || !validTitle() ? changed() : null;
  }
  async function reuse(session, hash, context = {}) {
    const p = pending.get(session.id);
    if (p) {
      // 连点可能拿到新标题。仍只核对原来的句柄，不取消这次弹出或再发深链。
      if (context.currentSession || (!p.context.currentSession && context.identity)) p.context = context;
      if (p.hash !== hash && currentSession(p)?.hash !== hash) return changed();
      await checkPending(p);
      if (pending.get(session.id) !== p) return (await p.promise) || changed();
      return pendingSource(p);
    }
    const w = lookup(session.id);
    // 上次只用了原窗口时，本次仍尝试弹出，避免一次回退永久改变打开方式。
    if (!w?.separate) return findIndependent(session, hash, context);
    if (native.isIconic(w.hwnd) && native.restoreIfMinimized?.(w.hwnd)) await wait(400);
    if (lookup(session.id) !== w) return changed();
    const seen = await currentHash(w, true);
    // 预览刚打开或正在消失时，UIA 可能短暂无结果。保留登记，不能据此重复弹窗。
    if (lookup(session.id) !== w) return changed();
    if (!seen) return await findIndependent(session, hash, context, w.hwnd) || changed();
    if (seen !== hash) {
      known.delete(session.id);
      return findIndependent(session, hash, context, w.hwnd);
    }
    if (!front(w)) {
      if (!await activate(w, () => lookup(session.id) === w) || !await matches(w, hash, true)) return changed();
    }
    return lookup(session.id) === w && front(w) && indexed(context, hash) ? remember(session, w, true, false) : changed();
  }

  async function opened(session, hash, window, context = {}) {
    if (pending.has(session.id)) return reuse(session, hash, context);
    const signal = controller.signal;
    const source = { hwnd: window.hwnd, pid: native.windowPid(window.hwnd) };
    if (window.pid && window.pid !== source.pid) return changed();
    const existing = () => !!isIndependent?.(source.hwnd, source.pid);
    const currentSource = () => checking.has(source) && !signal.aborted && front(source);
    // 没有明确的弹出控件时，仍可使用经过再次核验的原窗口。
    const fallback = async () => {
      if (!currentSource() || !await matches(source, hash) || !currentSource() || !indexed(context, hash)) return changed();
      return remember(session, source, false, false);
    };
    let independent = existing();
    // 深链接有时先激活窗口，再更新页头。读到旧标题时短暂重试，不把前台窗口当作目标会话。
    const readyBy = now() + 8000;
    checking.add(source);
    let candidate;
    try {
      for (let i = 0; ; i++) {
        if (!currentSource()) return changed();
        const seen = await probe.header(source.hwnd, independent && !context.valid);
        if (!currentSource()) return changed();
        independent ||= existing();
        if (seen && seen === hash) break;
        // 历史聊天不能在标题不可读时悄悄退回整窗输入。用户仍可在“已打开”手选窗口。
        if (i >= 44 || now() >= readyBy) return changed();
        await wait(180);
      }
      const before = new Set(native.enumCodexWindows().map((w) => w.hwnd));
      if (!before.has(source.hwnd) || !indexed(context, hash) || (context.valid && !context.valid())) return changed();
      // 桌面端也可能把新建草稿放进已有子窗。首次发送后原地使用，避免从子窗再弹一份。
      if (independent) {
        if (!existing() || !context.identity || !await matches(source, hash, !context.valid) || !currentSource() ||
            !existing() || !indexed(context, hash) || (context.valid && !context.valid())) return changed();
        return useExisting(session, source);
      }
      if (!await invoke(source.hwnd, source.pid, hash, signal)) return await fallback();
      // 新窗口常先进入前台，几秒后才挂上聊天页头。允许同进程的新句柄完成初始化。
      const deadline = now() + 8000;
      const currentWindow = () => checking.has(source) && !signal.aborted && alive(source) &&
        (!candidate || (checking.has(candidate) && alive(candidate)));
      for (let i = 0; i < 40 && now() < deadline && !signal.aborted && enabled(); i++) {
        await wait(180);
        if (!currentWindow()) return changed();
        const fresh = native.enumCodexWindows().filter((w) => !before.has(w.hwnd));
        if (fresh.length > 1) return changed();
        const hwnd = fresh[0]?.hwnd;
        const fg = native.foreground();
        if (hwnd && native.windowPid(hwnd) !== source.pid) return changed();
        if (!candidate && hwnd && fg === hwnd) {
          candidate = { hwnd, pid: source.pid, source: source.hwnd };
          checking.add(candidate);
        }
        if (candidate) {
          if (candidate.hwnd !== hwnd || !alive(candidate)) return changed();
          const match = await checkPopup({ session, hash, context, w: candidate }, currentWindow);
          if (!currentWindow() || match?.reason) {
            log('独立窗口核验已取消（' + (match?.reason || '窗口或进程已变化') + '）');
            return changed();
          }
          if (match) {
            const current = native.enumCodexWindows().filter((x) => !before.has(x.hwnd));
            if (current.length !== 1 || current[0].hwnd !== hwnd || !indexed(context, match.hash)) return changed();
            return remember(match.session, candidate, true, true);
          }
        } else if (fg !== source.hwnd && (!fg || before.has(fg) || native.windowPid(fg) !== source.pid)) return changed();
      }
      if (!candidate) return await fallback();
      if (!currentWindow()) return changed();
      // 能读到预览文档却读不到普通页头时，窗口并非在等初始加载。
      if (await currentHash(candidate, true)) {
        const seen = await windowHash(candidate);
        if (!seen || (seen !== hash && seen !== currentSession({ session, hash, context })?.hash)) return changed();
      }
      if (!currentWindow()) return changed();
      // 部分桌面版本会先显示空窗口，实测约 95 秒后才加载会话。不要占用导航锁等这段时间。
      const current = native.enumCodexWindows().filter((x) => !before.has(x.hwnd));
      if (current.length !== 1 || current[0].hwnd !== candidate.hwnd) return changed();
      const p = { session, hash, w: candidate, source, context, deadline: now() + PENDING_MS,
        ...Promise.withResolvers() };
      pending.set(session.id, p);
      log('独立窗口等待页头与会话索引一致，开始延迟核验');
      poll(p);
      return pendingSource(p);
    } finally {
      checking.delete(source);
      if (candidate) checking.delete(candidate);
    }
  }

  async function check(hwnd, pid, hash, requireFront, allowPreview = false) {
    const w = { hwnd, pid };
    return (!requireFront || front(w)) && await matches(w, hash, allowPreview) && (!requireFront || front(w));
  }
  // 点击关闭时重读窗口身份，不能借用列表缓存，不能激活或还原窗口。
  async function checkWindow(hwnd, pid, hash, minimized) {
    const w = { hwnd, pid };
    const signal = controller.signal;
    const current = () => checking.has(w) && !signal.aborted && alive(w) && native.isIconic(hwnd) === minimized;
    checking.add(w);
    try {
      return !!hash && current() && await (minimized ? probe.minimized(hwnd) : windowHash(w)) === hash && current();
    } finally { checking.delete(w); }
  }
  return { reuse, opened, check, checkWindow, forget, lookup, release, forWindow, isPending, destroyed,
    isPopout: (hwnd, pid) => !!forWindow(hwnd, pid) };
}

module.exports = { createWindowSessions, createProbe, uniqueTitle };
