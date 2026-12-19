'use strict';
const childProcess = require('node:child_process');
const path = require('node:path');

const script = path.join(__dirname, 'codex-focus.ps1').replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
const shell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const validId = (n) => Number.isSafeInteger(n) && n > 0;
const fail = (code) => ({ ok: false, code });

async function runFocus(hwnd, pid, signal) {
  if (signal?.aborted) return fail('cancelled');
  if (!validId(hwnd) || !validId(pid) || pid > 0x7fffffff) return fail('invalid');
  if (process.platform !== 'win32') return fail('unsupported');
  try {
    return await new Promise((resolve) => {
      childProcess.execFile(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script,
        '-WindowHandle', String(hwnd), '-ProcessId', String(pid)],
      { windowsHide: true, timeout: 4000, maxBuffer: 1024, signal }, (err, stdout) => {
        if (signal?.aborted) return resolve(fail('cancelled'));
        if (err) return resolve(fail(err.killed ? 'timeout' : 'failed'));
        try {
          const result = JSON.parse(stdout);
          if (typeof result?.ok === 'boolean') {
            return resolve({ ok: result.ok, code: typeof result.code === 'string' ? result.code : '' });
          }
        } catch { /* 不记录脚本输出 */ }
        resolve(fail('failed'));
      });
    });
  } catch {
    return fail('failed');
  }
}

function createComposerFocus({ native, accepts, locked, activate, run = runFocus }) {
  // 全桌面只有一个键盘焦点。取消后立即放行输入，即使激活窗口的异步调用还没有返回。
  let active = null;
  function finish(job, abort) {
    if (active !== job) return;
    active = null;
    clearTimeout(job.timer);
    job.release();
    if (abort) job.controller.abort();
  }

  function cancel(viewerId) {
    if (active && (viewerId == null || viewerId === active.viewerId)) finish(active, true);
  }

  async function focus(job, allowActivate) {
    try {
      const { hwnd } = job;
      if (locked() || !accepts(hwnd) || native.isIconic(hwnd)) return;
      const pid = native.windowPid(hwnd);
      if (!validId(pid) || pid > 0x7fffffff) return;
      if (native.foreground() !== hwnd) {
        // isFront 也接受窗口弹出的附属对话框。它在前台时不能把焦点移走。
        if (!allowActivate || native.isFront(hwnd) || !(await activate(hwnd))) return;
      }
      if (active !== job || locked() || !accepts(hwnd) || native.windowPid(hwnd) !== pid ||
          native.isIconic(hwnd) || native.foreground() !== hwnd) return;
      await run(hwnd, pid, job.controller.signal);
    } catch {
      // 聚焦只是辅助操作，失败不影响看画面和现有输入流程。
    } finally {
      finish(job, false);
    }
  }

  function start(viewerId, hwnd, allowActivate) {
    cancel();
    if (!viewerId || !validId(hwnd) || (run === runFocus && process.platform !== 'win32')) return;
    const job = { viewerId, hwnd, controller: new AbortController() };
    job.done = new Promise((resolve) => { job.release = resolve; });
    active = job;
    // 同时限制激活阶段，避免输入队列一直等待。
    job.timer = setTimeout(() => finish(job, true), 5000);
    job.timer.unref?.();
    void focus(job, allowActivate === true);
  }

  function beforeInput(viewerId, hwnd, t) {
    if (!active || t === 'm') return;
    if (active.viewerId === viewerId && active.hwnd === hwnd && (t === 't' || t === 'k')) return active.done;
    cancel();
  }

  return { start, cancel, beforeInput };
}

module.exports = { createComposerFocus, runFocus };
