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
  async function remember(targetId, sessions) {
    if (!enabled()) return null;
    const front = native.foreground();
    const frontPid = front && native.windowPid(front);
    const windows = native.enumCodexWindows().filter((w) => !w.minimized && native.isCodexWindow(w.hwnd));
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
