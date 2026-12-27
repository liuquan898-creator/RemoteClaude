'use strict';
const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const script = path.join(__dirname, 'codex-header.ps1').replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
const shell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

// 只取经核验的标题控件的摘要。原会话 ID 来自本机索引，不能由手机指定返回地址。
function headerHash(hwnd) {
  return new Promise((resolve) => {
    execFile(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
      script, '-WindowHandle', String(hwnd)], { windowsHide: true, timeout: 3000, maxBuffer: 512 }, (err, out) => {
      const s = !err && out.trim();
      resolve(/^[a-f0-9]{64}$/.test(s) ? s : '');
    });
  });
}

function titleHash(s) {
  return s && s.title && s.title.length < 200 ? createHash('sha256').update(s.title, 'utf8').digest('hex') : '';
}

function createAnswerView({ native, enabled, header = headerHash, idleMs, wait = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  async function remember(targetId, sessions, { bindings, hash } = {}) {
    if (!enabled()) return { interrupted: true };
    const front = native.foreground();
    const frontPid = front && native.windowPid(front);
    const windows = native.enumCodexWindows().filter((w) => !w.minimized && native.isCodexWindow(w.hwnd));
    // 会话可能已在另一个独立窗内。先查前台和本次登记的窗口，再查重启前已有的窗口。
    // 只切换窗口焦点，不把正在看的聊天改成待答会话。
    if (bindings && hash) {
      const preferred = bindings.lookup(targetId)?.hwnd;
      const rank = (w) => w.hwnd === front ? 0 : w.hwnd === preferred ? 1 : 2;
      const start = performance.now();
      for (const w of windows.sort((a, b) => rank(a) - rank(b))) {
        const { hwnd, pid } = w;
        const matched = await bindings.check(hwnd, pid, hash, false);
        if (!enabled() || native.foreground() !== front || (frontPid && native.windowPid(front) !== frontPid)) {
          return { interrupted: true };
        }
        if (!matched) continue;
        if (hwnd === front) return { current: hwnd, pid };
        if (idleMs() < performance.now() - start) return { interrupted: true };
        native.bringToFront(hwnd, false);
        await wait(120);
        return {
          current: hwnd, pid,
          async finish() {
            const untouched = () => enabled() && frontPid && native.foreground() === hwnd &&
              native.windowPid(front) === frontPid && idleMs() >= performance.now() - start;
            if (untouched() && await bindings.check(hwnd, pid, hash, true) && untouched()) {
              native.restoreForeground(front, frontPid);
            }
          },
        };
      }
    }
    const h = (windows.find((w) => w.hwnd === front) || (windows.length === 1 && windows[0]))?.hwnd;
    const pid = h && native.windowPid(h);
    const sameWindow = () => enabled() && native.isCodexWindow(h) && native.windowPid(h) === pid && !native.isIconic(h);
    if (!pid || !sameWindow()) return null;
    const original = await header(h);
    if (!sameWindow() || native.foreground() !== front) return { interrupted: true };
    const target = titleHash(sessions.find((s) => s.id === targetId));
    const unique = (hash) => {
      if (!hash) return null;
      const matches = sessions.filter((s) => titleHash(s) === hash);
      return matches.length === 1 ? matches[0].id : null;
    };
    const source = unique(original);
    // 标题只能决定是否需要导航。真正发送仍须在原卡片逐字核验题目、选项和输入框。
    if (front === h && source === targetId) return { current: h };
    return {
      async finish(hwnd, startedAt, openUrl) {
        // 只恢复本次临时切换的窗口。用户已经点了别处或在另一会话操作时以用户为准。
        const untouched = () => hwnd === h && sameWindow() && native.foreground() === h &&
          idleMs() >= performance.now() - startedAt;
        if (!untouched()) return;
        if (source && source !== targetId && unique(target) === targetId &&
            /^codex:[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(source)) {
          if (await header(h) !== target || !untouched()) return;
          await openUrl('codex://threads/' + source.slice(6));
          if (front !== h) await wait(450);
        }
        if (frontPid && front !== h && untouched() && native.windowPid(front) === frontPid) {
          native.restoreForeground(front, frontPid);
        }
      },
    };
  }
  return { remember };
}

module.exports = { createAnswerView, headerHash, titleHash };
